# syntax=docker/dockerfile:1.7
#
# Yelio GPU pod image: ComfyUI behind an authenticating proxy.
# Build context: services/comfy-pod
#   docker build --platform linux/amd64 -t <registry>/yelio-comfy-pod:<tag> services/comfy-pod
#
# Base images are pinned by digest. ComfyUI is pinned to a release commit and
# torch to an exact version. Model weights are NOT in the image: they are
# downloaded on first boot into the network volume and checked against
# models.manifest.json (sha256).

# --- stage 1: compile the proxy and downloader --------------------------------
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build
WORKDIR /build
RUN npm install --global --no-fund --no-audit typescript@5.9.3 @types/node@22
COPY src ./src
# The workspace tsconfig extends the monorepo base; here we compile standalone.
RUN echo '{"type":"module"}' > package.json \
 && printf '%s' '{"compilerOptions":{"target":"ES2023","lib":["ES2023"],"module":"NodeNext","moduleResolution":"NodeNext","strict":true,"skipLibCheck":true,"types":["node"],"typeRoots":["/usr/local/lib/node_modules/@types"],"rootDir":"src","outDir":"dist"},"include":["src"]}' > tsconfig.json \
 && tsc -p tsconfig.json

# --- stage 2: runtime ---------------------------------------------------------
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391

ARG COMFYUI_REF=81ede5430d11d1b4020e8bf0d84fbf990896696e
ARG TORCH_VERSION=2.9.1
ARG TORCHVISION_VERSION=0.24.1
# Without these the NVIDIA container runtime may expose the GPU without the compute
# libraries (torch then fails with "CUDA unknown error"). nvidia/cuda images set them too.
ENV NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility \
    DEBIAN_FRONTEND=noninteractive \
    PIP_NO_CACHE_DIR=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Node runs only the proxy and the model downloader.
COPY --from=node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 /usr/local/bin/node /usr/local/bin/node

# CUDA wheels bundle their own CUDA libraries, so only the host driver is needed.
RUN python3 -m venv /opt/venv
ENV PATH="/opt/venv/bin:${PATH}"
RUN pip install "torch==${TORCH_VERSION}" "torchvision==${TORCHVISION_VERSION}" \
      --index-url https://download.pytorch.org/whl/cu128

RUN git init /opt/ComfyUI \
 && git -C /opt/ComfyUI remote add origin https://github.com/Comfy-Org/ComfyUI.git \
 && git -C /opt/ComfyUI fetch --depth 1 origin "${COMFYUI_REF}" \
 && git -C /opt/ComfyUI checkout --detach FETCH_HEAD \
 && rm -rf /opt/ComfyUI/.git
RUN pip install -r /opt/ComfyUI/requirements.txt

WORKDIR /opt/yelio
COPY --from=build /build/dist ./dist
COPY models.manifest.json ./models.manifest.json
COPY start.sh ./start.sh
RUN chmod +x ./start.sh && echo '{"type":"module"}' > package.json

# Only the proxy port is meant to be reachable. ComfyUI itself listens on
# 127.0.0.1:8189 inside the container.
EXPOSE 8188
CMD ["/opt/yelio/start.sh"]
