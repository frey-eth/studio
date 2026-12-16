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
