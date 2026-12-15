# VPS discovery

Run on the Yelio VPS and share the output. All commands are read-only. Do not paste environment files or passwords.

```bash
uname -a; cat /etc/os-release | head -3
nproc; free -h; df -h /
docker --version; docker compose version; docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}'
ss -ltn
```

Decides: reuse of Postgres and Redis (separate database, user and Redis instance with `noeviction` for BullMQ), which reverse proxy to join, and whether FFmpeg rendering and ASR fit beside existing services without hurting them.
