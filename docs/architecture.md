# Yelio AI Video Factory: architecture

Status: the generation pipeline and budget control (M0, M1a) are implemented; the rest is proposed. Facts and unknowns: [verified-facts.md](verified-facts.md).

## 1. What the spec leaves open

| # | Gap | Proposed handling |
|---|---|---|
| 1 | Does the $50 cover storage? | Yes: all RunPod spend, storage included, sits under one $50 cap. |
| 2 | Claude, TTS and hosted video also cost money | Separate ledgers with their own monthly caps. Hosted fallback cap defaults to **$0 (off)**. |
| 3 | Wan 5B makes about 5 s silent clips at 704x1280 | A 30 s video is 6 scenes; upscale to 1080 wide and crop about 2% of height; audio is added in post. |
| 4 | Claude cannot watch a video | Visual QA reviews sampled frames; motion and audio are checked with FFmpeg and ASR; the human approver watches the whole file. |
| 5 | Content language, brand assets, what Yelio sells | Needed from the owner before M3. Stored in Brand Kit, never guessed in prompts. |
| 6 | Publishing channels and analytics source | Out of MVP. Publishing is a stub behind the approval gate until channels are chosen. |

## 2. Components

```
            Dashboard (Next.js)
                  | REST + SSE
              API (NestJS) ---------- PostgreSQL
                  |                       |
             Redis / BullMQ ------- Orchestrator worker (NestJS)
                                     |         |          |
                              Claude API   RunPod API   Media service (Python:
                                               |         FFmpeg, QA, ASR)
                                        GPU pod (on demand)       |
                                        auth proxy -> ComfyUI     |
                                               |                  |
                                               +---- Cloudflare R2
```

- Everything except the GPU pod runs on the VPS under Docker Compose.
- The TypeScript worker owns all queues, state and money. The Python media service is stateless: it receives R2 keys and a job spec, and returns result keys and measurements.
- The pod holds **no** R2, database or Claude credentials. The worker uploads inputs to ComfyUI and downloads outputs, then stores them in R2.
- ComfyUI has no built-in auth and the RunPod proxy is public, so the pod image runs ComfyUI on localhost behind a proxy that requires a per-session bearer token.

## 3. Monorepo layout (pnpm + Turborepo)

```
apps/api            NestJS HTTP API and SSE
apps/worker         NestJS standalone: queue processors, GPU lifecycle, watchdog
apps/dashboard      Next.js + shadcn/ui
services/media      Python: render, technical QA, subtitle alignment
services/comfy-pod  Dockerfile, auth proxy, model manifest (checksums)
packages/contracts  Zod schemas (API, agent I/O, jobs); JSON Schema export
packages/db         Prisma schema, migrations, client
packages/agents     Production runtime agents (prompts + schemas)
packages/providers  VideoProvider, ComfyUI, hosted, RunPod, TTS, storage, workflow JSON
packages/budget     Ledger and reservations
packages/config     Zod-validated environment
packages/telemetry  Logger and OpenTelemetry setup
.claude/            Claude Code DEVELOPMENT agents and commands only
```

`packages/agents` never imports from `.claude/`, and production images exclude it.

Built so far: `apps/worker`, `services/comfy-pod` and the `contracts`, `db`, `budget`, `providers`, `config` and `telemetry` packages. The others are added by their milestone.

## 4. Runtime agents

| Agent | Input | Output | Notes |
|---|---|---|---|
| Market Researcher | campaign brief | insights with source URLs | Web search tool, then a second structuring call |
| Creative Director | brief + insights | exactly 5 concepts | Brand rules in the system prompt |
| Script Writer | selected concept | timed script, voice-over lines | Duration budget enforced by schema + code |
| Storyboard Artist | script + characters | scenes: keyframe prompt, motion prompt, camera, duration | 1 to 8 scenes, each at most 5 s |
| Video Producer | approved storyboard | render plan: workflow, seeds, takes, cost estimate | Mostly deterministic code; the model never spends money |
| Quality Reviewer | frames, script, brand kit | scored findings | Advisory; cannot approve |

Each agent is one structured-output call: Zod schema in, JSON Schema to the API, Zod validation of the reply, one repair retry, then fail. Every run stores model id, prompt version, tokens and cost. Model ids come from configuration (default `claude-opus-5-5`; cheaper models per agent only after an eval shows equal quality). Refusals (`stop_reason`) are handled explicitly. Fetched web text is treated as data: the researcher has no tool that writes, publishes or spends.

**Brand guard (deterministic, not left to a model):** a banned-phrase list (dating, matchmaking and equivalents in every content language) runs over concepts, scripts, subtitles and captions. A hit blocks the artifact.

## 5. Generation

```ts
interface VideoProvider {
  readonly id: 'comfyui' | 'hosted';
  isReady(): Promise<boolean>;
  uploadInput(data: Uint8Array, name: string): Promise<string>;
  submit(req: SubmitRequest): Promise<{ externalId: string }>;   // caller chooses the id
  poll(externalId: string): Promise<ProviderStatus>;          // source of truth
  watch(externalId: string, on: (percent: number) => void): () => void; // progress only
  fetchOutput(ref: OutputRef): Promise<Uint8Array>;
  cancel(externalId: string): Promise<void>;
}
```

`GenerationSpec.kind` is `TEXT_TO_IMAGE` or `IMAGE_TO_VIDEO`. `HostedVideoProvider` implements the same interface.

- **Workflow templates** are versioned API-format JSON files plus a typed parameter map (`prompt -> node 6.text`). The template hash is stored on every job, so any take can be reproduced.
- **Progress** comes from `/ws`; completion is decided by `/queue` then `/history/{prompt_id}`. A dropped socket never loses a job.
- **Retries:** transport errors retry with backoff (3x). Out-of-memory or node errors do not retry blindly. The job id is sent as ComfyUI's `prompt_id` and saved before submitting, so a crash resumes by polling and does not resubmit.
- **Fallback** to hosted only if enabled, its ledger has room, and the failure is infrastructural (no GPU stock, repeated pod failure), never a content rejection.
- **Order of spend:** keyframes first, a human approves them, then video. Rejecting a still costs far less than rejecting a clip.

## 6. Budget and GPU lifecycle

RunPod charges for pod **time**, including boot and idle, so the unit that guards money is the GPU session.

1. Jobs carry an estimate (seconds x hourly rate x safety factor).
2. To start a session, atomically reserve `maxSessionCost` in the month's ledger:
   `UPDATE budget_periods SET reserved_micros = reserved_micros + $amt WHERE id = $id AND spent_micros + reserved_micros + $amt <= limit_micros;`
   Zero rows updated means refuse. No read-then-write.
3. Create the pod with `stopAt = now + maxSessionCost / hourlyRate` and an `Idempotency-Key`. **RunPod enforces this deadline even if the VPS is down.**
4. Each job reserves inside the session allowance before `/prompt`. No room, or the deadline is too close, means the job waits.
5. When the queue is empty for 5 minutes, or on any fatal error, terminate the pod. The network volume keeps the models.
6. Settle: charge measured time, release the remainder. A daily reconciliation replaces estimates with `GET /v2/billing/pods` amounts and records storage.

Backstops, independent of one another:

| Layer | Stops |
|---|---|
| Ledger limit set below $50 (default $47) | rounding and billing lag |
| `stopAt` on every pod | dead or partitioned worker |
| Watchdog every minute: terminate any pod without an active session | orphans, crashes between create and persist |
| **RunPod prepaid balance, auto-pay off, at most $50 loaded per month** | any bug in our code |

The last row is the only true hard cap and is an owner action in the RunPod console. A stop request that fails raises an alert and keeps retrying. Alerts fire at 50, 80 and 95%. Concurrency 1 is enforced twice: BullMQ global concurrency and a unique `active_slot` column on `gpu_sessions`. Months are UTC.

**Cost per approved video** = (GPU + LLM + TTS + hosted spend attributed to the campaign, rejected takes included) / approved videos. Storage and idle time are spread across the month's sessions.

### Capacity estimate (to be replaced by the M1 benchmark)

Network volume requires Secure Cloud. With 50 GB ($3.50/month) and $0.89/h, roughly $43 of compute is about 48 GPU hours. At the model card's worst case of 9 min per clip, 6 scenes x 2 takes is about 108 min, near **$1.60 per 30 s video**, so very roughly 25 videos a month before keyframes and boot time.

Alternative: Community Cloud at about $0.34/h without a network volume means downloading about 17 GB on every cold start, or paying stopped-disk storage and risking that the host has no free GPU. Recommendation: **Secure + network volume** for the MVP, then compare using measured numbers.

## 7. Jobs, idempotency, observability

- Queues: `agents`, `gpu` (concurrency 1), `tts`, `render`, `qa`, `maintenance`.
- Postgres is the source of truth; a BullMQ job carries only an id. State change and enqueue go through an outbox table so neither is lost.
- Every job has a unique `idempotency_key` (hash of type, input ids, template version, seed, take number).
- Timeouts per job type; exponential backoff with a cap; failed jobs stay visible and manually retryable.
- JSON logs with `campaignId`, `jobId`, `sessionId`, `traceId`. OpenTelemetry context propagates API -> queue -> worker -> media service. Exporter endpoint is configuration.

## 8. Media pipeline and QA

Per scene: keyframe -> takes -> selected take. R2 keys separate `takes/` (immutable originals) from `selected/`.

Render (FFmpeg): normalize clips -> scale to 1080 wide, crop to 1080x1920 -> colour grade (Brand Kit LUT) -> concatenate -> voice-over + licensed music with ducking -> burn subtitles (ASS, a font covering the content language) -> overlay the real logo file. The video model is never asked to draw logos or text.

| Check | Method | Default gate |
|---|---|---|
| Resolution, FPS, duration | ffprobe | 1080x1920, 24 fps, within 0.5 s of plan: block |
| Loudness, clipping | ebur128 / astats | about -14 LUFS, true peak <= -1 dBTP: block |
| Black or frozen segments | blackdetect, freezedetect | block |
| Subtitle accuracy | ASR of final audio vs script (word error rate) | threshold tuned in M4 |
| Logo | template match in expected region | block |
| Character consistency, storytelling, brand compliance | Quality Reviewer on sampled frames + script | warn; a human decides |

**Approval:** nothing is published without an approval by an `APPROVER` bound to the exact render SHA-256, with all blocking checks passed. Re-rendering voids it. A QA override requires a written reason and is audited.

## 9. Security

Secrets come from the environment (`.env` ignored, `.env.example` committed). Dashboard login with roles `ADMIN`, `EDITOR`, `APPROVER`; API not exposed without auth. R2 bucket private, short-lived signed URLs. Pod images and model files pinned by digest/checksum. No custom ComfyUI nodes unless pinned and reviewed.
