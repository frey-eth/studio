# Verified facts and open assumptions

Checked 2026-12-14. Prices and APIs change: re-check before spending money.

## Verified from primary sources

| Fact | Source |
|---|---|
| Wan 2.2 TI2V-5B: Apache 2.0, 24 fps, 720p as 1280x704 or 704x1280, 24 GB VRAM for the official single-GPU command, "under 9 minutes" per 5 s clip without optimization | [model card](https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B) |
| Official ComfyUI template: `wan2.2_ti2v_5B_fp16` (9.31 GB), `umt5_xxl_fp8_e4m3fn_scaled` (6.27 GB), `wan2.2_vae` (1.31 GB); nodes `UNETLoader`, `CLIPLoader`, `VAELoader`, `ModelSamplingSD3` (shift 8), `Wan22ImageToVideoLatent` (length 121), `KSampler` (20 steps, cfg 5, uni_pc/simple), `VAEDecode`, `CreateVideo` (24 fps), `SaveVideo` | [template JSON](https://raw.githubusercontent.com/Comfy-Org/workflow_templates/main/templates/video_wan2_2_5B_ti2v.json) |
| ComfyUI WebSocket events: `execution_start`, `executing`, `progress`, `executed`, `execution_cached`, `execution_success`, `execution_error`, `execution_interrupted`, `status` | [messages](https://docs.comfy.org/development/comfyui-server/comms_messages) |
| ComfyUI routes: `/prompt`, `/history/{id}`, `/upload/image`, `/view`, `/interrupt`, `/ws` | [routes](https://docs.comfy.org/development/comfyui-server/comms_routes) |
| RunPod REST v2: `POST /v2/pods` takes `stopAt` and an `Idempotency-Key`; `POST /v2/pods/{id}/action` does `start`/`stop`/`terminate`; pod object returns hourly `cost`; `GET /v2/billing/pods` returns billed amounts; `GET /v2/catalog/gpus` returns list prices | [OpenAPI](https://api.runpod.io/v2/openapi.json) |
| RunPod bills pods per second. Network volume $0.07/GB/month (under 1 TB); stopped volume disk $0.20/GB/month | [pricing](https://docs.runpod.io/pods/pricing) |
| Network volumes work on Secure Cloud only | [network volumes](https://docs.runpod.io/storage/network-volumes) |
| Pod HTTP proxy is public and cuts requests at 100 s; the application must authenticate | [ports](https://docs.runpod.io/pods/configuration/expose-ports) |

Also checked against ComfyUI source (`master`): `POST /prompt` accepts a client `prompt_id` (the server validates it; our UUIDs must pass in M1b), `Wan22ImageToVideoLatent` takes `vae, width, height, length, batch_size, start_image`, and `/upload/image` returns `{name, subfolder, type}`. The exact shape of a `/history` entry was not confirmed, so the provider collects any output file reference and M1b must verify it.

## Third-party only (confirm in the RunPod console)

- RTX 4090: about **$0.89/h Secure**, **$0.34/h Community** ([example](https://aliteq.com/runpod-review)). The code reads the real rate from the API and never hard-codes it.

## Not verified

| Assumption | How it gets verified | Blocks |
|---|---|---|
| Yelio VPS CPU, RAM, disk, OS, existing Postgres/Redis/reverse proxy. No Yelio code or config was found in the neighbouring projects folder. | Run `docs/vps-discovery.md` | M2 deploy |
| Both workflow JSON files are accepted by a real ComfyUI | M1b first run | real generation |
| Real Wan 5B time per clip in ComfyUI at 704x1280 on the chosen GPU | M1b benchmark | capacity plan |
| Pod proxy carries ComfyUI's WebSocket reliably | M1b spike (design already falls back to polling) | nothing |
| `stopAt` behaves as documented for a pod with a network volume | M1b test with a 10-minute deadline | real budget use |
| Lower-cost GPUs (e.g. RTX 3090) give better cost per clip | M1b benchmark | GPU choice |
| Keyframe model and its licence. Candidate with reference images: Qwen-Image-Edit-2511 ([Apache 2.0](https://huggingface.co/Qwen/Qwen-Image-Edit-2511)); FLUX.1 schnell not yet checked | M1b spike | character consistency |
| TTS vendor and quality in the content language | M4 | voice-over |
| Hosted video provider, price and terms | M5 | fallback |


## Verified on a real GPU (2026-12-16, M1b first run)

One 25-frame (1.04 s) 704x1280 image-to-video clip on a RunPod **Community Cloud NVIDIA L40** (RTX 4090 was out of stock in every datacenter probed). Image built by GitHub Actions and pulled from GHCR.

| Fact | Result |
|---|---|
| Pod image starts, models download and pass sha256, ComfyUI loads on CUDA 12.8 | yes (after adding `NVIDIA_VISIBLE_DEVICES` and `NVIDIA_DRIVER_CAPABILITIES`; the first attempt on another host failed with `CUDA unknown error`, cause not isolated: missing env or that host's driver) |
| ComfyUI accepts our UUID as `prompt_id`; `/history` shape matches the provider | yes |
| Output | h264, 704x1280, 24 fps, 25 frames, 299 KB; first frame is the input image, motion present |
| Time from pod create to ready (image pull + 18 GB download + ComfyUI start) | 5 min 43 s, models downloaded fresh (Community has no network volume) |
| Generation time, 25 frames | 58 s; a full 121-frame clip is not measured yet |
| Cost | session $0.077 (L40 at $0.69/h), job share $0.011; total spent so far $0.245 including two aborted attempts |
| Pod terminated afterwards, ledger settled, 0 pods left | yes |
| Network volumes can be created through the REST API (`POST /v2/network-volumes`) and Secure Cloud availability is not shown by the catalog; availability can only be probed by trying to create a pod | yes |
| Docker Desktop pushes of the 5 GB image failed 5 times on this network; a GitHub Actions build + GHCR push worked (8 min 52 s) and the package was publicly pullable | yes |

Still unverified: a full 121-frame clip time, RTX 4090 behaviour, WebSocket progress through the proxy on a real pod, the R2 adapter, `stopAt` firing on its own, billing reconciliation against `/v2/billing/pods`, keyframe (text-to-image) model.
