# API contracts (v1)

Base path `/api/v1`, JSON, session cookie auth. These become Zod schemas in `packages/contracts`, the single source for API validation, dashboard types and agent output schemas. Data model: [schema.prisma](../packages/db/prisma/schema.prisma).

## Conventions

- `POST` calls that start work require an `Idempotency-Key` header and return `202 { operationId, status }`. Repeating a key returns the original result; reusing it with a different body is `409`.
- Errors: `{ "error": { "code", "message", "details?", "traceId" } }`. Codes: `VALIDATION_FAILED` 400, `UNAUTHENTICATED` 401, `FORBIDDEN` 403, `NOT_FOUND` 404, `INVALID_STATE` 409, `IDEMPOTENCY_MISMATCH` 409, `BRAND_VIOLATION` 422, `QA_BLOCKED` 422, `BUDGET_EXCEEDED` 402.
- Money is a string of micro-USD. Lists use `?cursor=&limit=` and return `{ items, nextCursor }`.

## Endpoints

| Method and path | Purpose | Role |
|---|---|---|
| `POST /auth/login`, `POST /auth/logout` | session | any |
| `GET/POST /brand-kits`, `GET /brand-kits/:id`, `POST /brand-kits/:id/versions` | Brand Kit (versioned, never edited in place) | ADMIN |
| `POST /assets/uploads`, `POST /assets/:id/complete`, `GET /assets/:id/url` | signed R2 upload and download | EDITOR |
| `GET/POST /brand-kits/:id/characters` | character references | EDITOR |
| `GET/POST /campaigns`, `GET/PATCH /campaigns/:id` | campaigns | EDITOR |
| `POST /campaigns/:id/concepts:generate` | research + 5 concepts | EDITOR |
| `POST /concepts/:id/select` | select one, generates script and storyboard | EDITOR |
| `GET /storyboards/:id`, `PATCH /scenes/:id` | storyboard editor (draft only) | EDITOR |
| `POST /storyboards/:id/approve` | freeze the storyboard | EDITOR |
| `POST /storyboards/:id/keyframes:generate` | GPU stage 1 | EDITOR |
| `POST /scenes/:id/keyframe:approve` | gate before video spend | EDITOR |
| `POST /storyboards/:id/videos:estimate` | cost preview, spends nothing | EDITOR |
| `POST /storyboards/:id/videos:generate` | GPU stage 2 | EDITOR |
| `POST /scenes/:id/regenerate`, `POST /scenes/:id/select-take` | takes | EDITOR |
| `POST /storyboards/:id/renders` | voice, subtitles, render, QA | EDITOR |
| `GET /renders`, `GET /renders/:id`, `GET /renders/:id/qa` | library, preview, QA | any |
| `POST /renders/:id/approval` | approve or reject | APPROVER |
| `POST /renders/:id/publications` | publish (post-MVP; needs valid approval) | APPROVER |
| `GET /jobs`, `POST /jobs/:id/cancel`, `POST /jobs/:id/retry` | production queue | EDITOR |
| `GET /events` (SSE) | job progress, session state, budget alerts | any |
| `GET /budget?month=`, `PUT /budget/:category` | ledger and limits (GPU limit can never exceed the env maximum) | any / ADMIN |
| `GET /gpu/sessions`, `POST /gpu/sessions/:id/stop` | GPU state and kill switch | ADMIN |
| `GET /analytics/campaigns/:id` | cost per approved video; performance post-MVP | any |

## Key payloads

```ts
const Objective = z.enum(['BRAND_AWARENESS', 'USER_ACQUISITION', 'EXPERT_ACQUISITION']);

const CampaignBrief = z.object({
  goal: z.string().min(10).max(1000),
  audience: z.string().min(5).max(1000),
  keyMessage: z.string().max(500),
  callToAction: z.string().max(120),
  durationSec: z.number().int().min(10).max(40),
  constraints: z.array(z.string().max(200)).max(20).default([]),
});

const CreateCampaign = z.object({
  name: z.string().min(1).max(120),
  brandKitId: z.string().uuid(),
  objective: Objective,
  brief: CampaignBrief,
  maxCostMicros: z.string().regex(/^\d+$/).optional(),
});

const Concept = z.object({
  title: z.string(), hook: z.string(), narrative: z.string(),
  visualStyle: z.string(), targetEmotion: z.string(), rationale: z.string(),
});
const ConceptSet = z.object({ concepts: z.array(Concept).length(5) });

const StoryboardScene = z.object({
  position: z.number().int().min(1),
  keyframePrompt: z.string(), motionPrompt: z.string(),
  voiceLine: z.string().nullable(),
  durationMs: z.number().int().min(1000).max(5000),
  characterIds: z.array(z.string().uuid()),
});
const Storyboard = z.object({ scenes: z.array(StoryboardScene).min(1).max(8) });

const ApprovalRequest = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  renderSha256: z.string().length(64),
  comment: z.string().max(2000).optional(),
  overrideReason: z.string().min(10).optional(),
});
```

Array length and number limits are enforced by Zod after the model replies, because structured-output schemas do not express all of them.

## Internal: media service (private network only)

| Call | Body | Result |
|---|---|---|
| `PUT /renders/:idempotencyKey` | render spec with signed input URLs and output URL | `202` |
| `GET /renders/:idempotencyKey` | | status, output metadata |
| `PUT /qa/:idempotencyKey`, `GET /qa/:idempotencyKey` | render URL, expected values, script | check list |
