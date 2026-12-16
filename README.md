# Yelio AI Video Factory

Automated marketing video production with human approval and a hard GPU budget.

**Status: M0 and M1a done. The first real GPU clip has been generated on RunPod (M1b partly done); M2 (API, queues, outbox) is in progress: queues and outbox are written, the API is not.** The generation pipeline runs end to end against fake RunPod and ComfyUI servers. It has **not** run on a real GPU yet; there is no API or dashboard yet.

## Run it locally (spends nothing)

Needs Node 22+, pnpm 11 and Docker. Postgres listens on 55432, Redis on 56379.

```bash
pnpm install
```

```bash
cp -n .env.example .env
```

```bash
pnpm infra:up && pnpm build && pnpm db:migrate
```

```bash
pnpm -s cli generate image --prompt "warm morning light over a cafe table"
```

```bash
pnpm check
```

`pnpm -s cli help` lists the other commands. With `GPU_BACKEND=fake` the media files are placeholders, not real images or video, and spend is recorded under months prefixed `fake:`.

When real GPUs are enabled, run `pnpm -s cli watchdog` as a service: it is what stops idle pods.

## Documents

- [Architecture](docs/architecture.md)
- [Implementation plan](docs/implementation-plan.md)
- [API contracts](docs/api-contracts.md)
- [Database schema](packages/db/prisma/schema.prisma)
- [Verified facts and open assumptions](docs/verified-facts.md)
- [VPS discovery](docs/vps-discovery.md)

## Web app (API + dashboard)

The HTTP API is Go (`apps/api`); the worker (TypeScript) runs GPU jobs; the dashboard is
Next.js (`apps/dashboard`). Prisma migrations in `packages/db` own the schema.

Local run, after `pnpm infra:up && pnpm db:migrate && pnpm build` with `GPU_BACKEND=fake`:

```bash
set -a; . ./.env; set +a
go -C apps/api build -o "$PWD/.data/api" . && .data/api            # API on :8080
node --env-file=.env apps/worker/dist/main.js                     # worker
pnpm --filter @yelio/dashboard dev                                # http://localhost:3010
```

Create a user (password 12+ characters, read from `YELIO_PASSWORD`):
`api create-user you@example.com ADMIN`.

### Server

`deploy/docker-compose.prod.yml` runs Postgres, Redis, API, worker and dashboard. Secrets go in
`deploy/prod.env` (git-ignored): the `RUNPOD_*` values, `POD_TOKEN_SECRET`, `POSTGRES_PASSWORD`,
`GPU_BUDGET_LIMIT_USD`, and a `POD_NAMESPACE` that no other worker uses.

```bash
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/prod.env up -d --build
```

Only `127.0.0.1:3010` is published. Open it through a tunnel:
`ssh -N -L 3010:127.0.0.1:3010 <server>`.

Each database has its own budget ledger: two installations on one RunPod account do not share
a spending limit, so split the cap between them.

### Public access

The dashboard runs on Vercel (`vercel deploy --prod` in `apps/dashboard`, with `API_URL` set to the
public API address) and forwards `/api` to the VPS. The API is published by the `tunnel`
service (`--profile public`), which reads `deploy/tunnel/config.yml` and the credentials file
written by `cloudflared tunnel create`. Set `WEB_ORIGIN` to the Vercel address and
`COOKIE_SECURE=true`.

For Claude on your own subscription set `LLM_BACKEND=claude-code` and
`CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`). Runs use your plan limits.
