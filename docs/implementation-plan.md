# Implementation plan

Every milestone ends with: tests, typecheck, lint, a demonstrated run, updated docs, and a report of what is done and left. The dashboard stays minimal until the pipeline works end to end.

| Milestone | Delivers | Done when | Needs from owner |
|---|---|---|---|
| **M0 Foundation** | pnpm + Turborepo, strict TS, lint, CI scripts, config, logging, telemetry, Prisma migration, Docker Compose (Postgres, Redis) | `pnpm typecheck lint test` passes; migration applies to a fresh database | nothing |
| **M1a Pipeline, no GPU** | provider interface, `ComfyUIProvider`, workflow templates, budget ledger, RunPod client, session manager, watchdog, R2 adapter, CLI `generate`; fake ComfyUI and fake RunPod servers | tests prove: concurrent reservations never exceed the limit; crash after submit does not resubmit; idle and failed sessions terminate | nothing |
| **M1b Real GPU** | pod image with auth proxy, model manifest, network volume setup, `stopAt` drill, benchmark | one keyframe and one 5 s clip reach R2 from one command; pod gone afterwards; time and cost per clip recorded | RunPod account and key, prepaid credit with auto-pay off, R2 bucket and keys, approval to spend (suggested cap **$5**) |
| **M2 API and orchestration** | NestJS API, auth, BullMQ, outbox, SSE, VPS deployment | pipeline runs from the API on the VPS | VPS discovery output, access, domain |
| **M3 Agents** | six agents, brand guard, eval set | campaign in, 5 concepts out, selected concept becomes an editable storyboard | Anthropic key and cap, Brand Kit, language, product description |
| **M4 Post-production and QA** | TTS provider, subtitles, FFmpeg render, technical and AI QA, approval | **MVP acceptance** below, via API | TTS choice, logo, font, licensed music |
| **M5 Dashboard and resilience** | the ten dashboard areas, storyboard editor, hosted fallback | a non-developer completes the flow | hosted vendor and cap |
| **M6 Publishing and analytics** | channel adapters, metrics import | approved video published and measured | channels and API access |

A thin review page (preview + approve) ships in M4 so that MVP approval does not depend on M5.

## Progress

**M0 done.** **M1a done**, verified by `pnpm check` (lint, typecheck, 36 tests against real Postgres) and a CLI run on the fake backend.

**M1b first real GPU run succeeded** (25-frame clip on a Community L40, $0.245 spent in total; see verified-facts). Still open in M1b: full 121-frame clip timing, `stopAt` drill, billing reconciliation, R2, keyframe model.

**M1b pod image written** (`services/comfy-pod`: auth proxy, checksum-verified model manifest, Dockerfile, entrypoint; 22 tests, including the worker's `ComfyUIProvider` through the proxy). Not yet run on a GPU. Still needed from the user to finish M1b: RunPod account/key, registry for the image, R2 bucket/keys, spend approval.

Carried forward:

- `HostedVideoProvider` and fallback: M5, once a vendor is chosen.
- BullMQ queues and the outbox publisher: M2. Until then the CLI runs one job at a time.
- Billing reconciliation and storage cost entries (`GET /v2/billing`): M1b. Ledger GPU figures are estimates from pod time until then.
- R2 adapter is written but has never talked to R2: M1b.
- Keyframe workflow assumes a single-file checkpoint; the model choice is still open: M1b.
- Prisma is pinned to 6.x; upgrading to 7 needs driver-adapter changes.

## MVP acceptance test (end of M4)

1. Create one campaign.
2. Receive five concepts; select one.
3. Review and approve the storyboard, then the keyframes.
4. Generate at least four scenes on the GPU.
5. Render 1080x1920 with voice-over, music, subtitles, grade and logo.
6. QA report has no blocking failure.
7. An approver approves that exact file.
8. Ledger shows cost per approved video, matching RunPod billing within 5%, and no pod is left running.

## M1 test cases for money

- 100 parallel reservations against a small limit: total held never exceeds it.
- Pod created, worker killed before saving `podId`: watchdog finds and terminates it (pods are named after the session id).
- Terminate call fails: retried and alerted; session stays active so no second pod starts.
- Deadline too near for a job: job waits, is not submitted.
- Month rollover while a session is open: cost lands in the month it was reserved.

## Risks

| Risk | Mitigation |
|---|---|
| Wan 5B quality below "cinematic" | judge on M1b samples before building further; hosted provider as the alternative |
| Character drifts between scenes | reference-image keyframe model, then image-to-video from approved stills; limit recurring characters |
| No GPU stock in the volume's data center | pick the data center from catalog availability; queue and alert; fallback if enabled |
| Cold start eats budget | batch jobs per session; measure boot time in M1b |
| Rendering overloads the shared VPS | CPU and memory limits; measure in M2 |

## Decision 2026-12-16: the API is written in Go

The owner asked for the API in Go instead of NestJS. Go serves HTTP and writes state plus
outbox rows; the TypeScript worker still owns GPU sessions, budget reservation and providers.
Shared rules (generation parameters) are tested on both sides against
`packages/contracts/fixtures/`. Built: auth, keyframe upload, jobs, budget view, GPU sessions
and stop, event stream, dashboard, VPS compose. Not built: campaigns, concepts, storyboards,
rendering, QA, approval. `PUT /budget/GPU` is refused: the limit is server configuration.

### M3 first slice (2026-12-16)

Built: Brand Kit (versioned), campaigns, market researcher (web search) and creative director
(five concepts), banned-phrase guard, Claude budget (`LLM_BUDGET_LIMIT_USD`), concept selection.
Not yet run against the real Claude API (no key). Not built: script, storyboard, eval set.
