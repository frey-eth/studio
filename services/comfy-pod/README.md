# GPU pod image (`services/comfy-pod`)

What runs on the rented GPU: ComfyUI on `127.0.0.1:8189`, and an authenticating proxy on `0.0.0.0:8188` (the only port the pod exposes). The pod holds no R2, database or Claude credentials; the worker uploads inputs and downloads outputs through the proxy.

## Parts

| File                   | Purpose                                                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/proxy.ts`         | Bearer-token proxy (HTTP and WebSocket). Constant-time token check, route allowlist, 64 MiB body cap, no dependencies. Refuses to start with a token under 24 characters. |
| `src/models.ts`        | Downloads the pinned model files, checks size and sha256, writes a `.verified` marker so later boots skip hashing 18 GB. A mismatching download is deleted, never used.   |
| `models.manifest.json` | The three Wan 2.2 5B files, pinned to one Hugging Face commit, with sha256 and size taken from Hugging Face's LFS metadata.                                               |
| `start.sh`             | Entry point: checks token, ensures models, links model folders to the volume, starts ComfyUI and the proxy; exits if either dies.                                         |
| `Dockerfile`           | Ubuntu 24.04 (digest pinned), Python 3.12, torch 2.9.1 + cu128, ComfyUI pinned to commit `81ede54…` (release v0.49.0).                                                    |

Allowed routes (anything else is a 404 even with a valid token): `GET /system_stats`, `POST /upload/image`, `POST /prompt`, `GET|POST /queue`, `GET /history/<id>`, `GET /view`, `POST /interrupt`, `GET /ws`.

## Build

```bash
docker build --platform linux/amd64 -t <registry>/yelio-comfy-pod:<tag> services/comfy-pod
```

Push it to a registry RunPod can pull from, then set `RUNPOD_POD_IMAGE` to the tag (better: to `name@sha256:digest`). If the registry is private, RunPod needs registry credentials; how to attach them to a pod created through the REST API has not been checked.

## Network volume

Models are about **18.1 GB** (9.99 + 6.74 + 1.41). A 30 GB volume leaves room for a second model, about $2.10 a month at the listed $0.07/GB/month. The first pod that mounts an empty volume downloads everything (billed GPU time, roughly the download time of 18 GB); later pods find the files verified and start straight away.

## Verified on real hardware

Boots on a RunPod Community L40, downloads and checks the models, runs the Wan 2.2 workflow and returns a valid clip through the proxy. The Dockerfile sets `NVIDIA_VISIBLE_DEVICES` and `NVIDIA_DRIVER_CAPABILITIES`, and `start.sh` prints GPU diagnostics and exits with a clear message if CUDA is unusable.

## Image builds

Docker Desktop pushes of this 5 GB image kept failing on a flaky network. The workflow `.github/workflows/pod-image.yml` builds it on GitHub and pushes it to `ghcr.io/<owner>/yelio-comfy-pod:<commit>`. Set `RUNPOD_POD_IMAGE` to that tag.

## Not verified yet

- Full 121-frame clip time, and behaviour on an RTX 4090.
- WebSocket progress through the proxy on a real pod.
- That Hugging Face download speed is typical (one fresh download took under 6 minutes in total).
- No keyframe (text-to-image) model is in the manifest yet; that choice is an M1b spike.
