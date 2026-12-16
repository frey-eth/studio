#!/bin/bash
# Pod entrypoint. Fails closed: no token, no ComfyUI.
set -eu
set +x

if [ -z "${COMFY_AUTH_TOKEN:-}" ] || [ "${#COMFY_AUTH_TOKEN}" -lt 24 ]; then
  echo "COMFY_AUTH_TOKEN is missing or shorter than 24 characters; refusing to start" >&2
  exit 1
fi

MODELS_ROOT="${COMFY_MODELS_DIR:-/workspace/models}"
COMFY_DIR=/opt/ComfyUI
export COMFY_MODELS_DIR="$MODELS_ROOT"

# 1. Make sure the pinned model files are on the network volume (no-op when verified).
node /opt/yelio/dist/models-main.js

# 2. Point ComfyUI's model folders at the volume.
for dir in diffusion_models text_encoders vae checkpoints; do
  mkdir -p "$MODELS_ROOT/$dir"
  rm -rf "${COMFY_DIR:?}/models/$dir"
  ln -s "$MODELS_ROOT/$dir" "$COMFY_DIR/models/$dir"
done

# 2b. Fail fast, with a readable reason, if the GPU is not usable from Python.
echo "--- GPU diagnostics" >&2
nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader >&2 || echo "nvidia-smi failed" >&2
if ! python -c "import torch,sys; print('torch', torch.__version__, 'cuda', torch.version.cuda, 'available', torch.cuda.is_available()); sys.exit(0 if torch.cuda.is_available() else 1)" >&2; then
  echo "CUDA is not usable in this container (driver too old for CUDA 12.8, or no GPU); exiting" >&2
  exit 3
fi

# 3. ComfyUI on loopback only, then the authenticating proxy on the public port.
cd "$COMFY_DIR"
python main.py --listen 127.0.0.1 --port "${COMFY_INTERNAL_PORT:-8189}" --disable-auto-launch &
COMFY_PID=$!
node /opt/yelio/dist/proxy-main.js &
PROXY_PID=$!

# If either process dies the pod is useless: exit so the failure is visible.
wait -n "$COMFY_PID" "$PROXY_PID"
STATUS=$?
echo "a pod process exited (status $STATUS); shutting down" >&2
kill "$COMFY_PID" "$PROXY_PID" 2>/dev/null || true
exit "$STATUS"
