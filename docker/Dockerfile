# syntax=docker/dockerfile:1.7
#
# Blockbuster Studio image.
#
# Stage "app"      -> builds the Node/TypeScript studio server + web SPA.
# Stage runtime     -> CUDA 12.8 PyTorch base (RTX 4090 + 5090/Blackwell), ComfyUI headless,
#                       Node runtime, and the built studio app, wired together by /opt/start.sh.
#
# Base image: runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404 (CUDA 12.8.1, torch 2.8.0, Ubuntu 24.04).
#   Chosen because it is the image Runpod's own API docs use as the example pod image, so it is very
#   likely already cached on Runpod hosts. The first real test (2026-09-24) used a brand-new tag and
#   spent ~9 minutes pulling at ~10 MB/s; a cached base cuts that to our own layers only.

# ---------------------------------------------------------------------------
# Stage: app  (build the Node app; native deps compiled here are linux/amd64 + this Node major)
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS app
WORKDIR /src/app

# better-sqlite3 has no prebuilt binary for this platform/Node combo and falls back to node-gyp,
# which needs python3 + a C/C++ toolchain. Installed only in this stage (discarded after build).
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

# Install deps first for layer caching.
COPY app/package.json app/package-lock.json ./
RUN npm ci

# Copy the rest of the app source + the shared model manifest, then build.
COPY app/ ./
COPY config/ ../config/
RUN npm run build

# Prune devDependencies out of node_modules; better-sqlite3's compiled binding stays
# (it's a regular dependency), built against this same Node 22 / linux-x64 ABI.
RUN npm prune --omit=dev

# ---------------------------------------------------------------------------
# Stage: runtime
# ---------------------------------------------------------------------------
FROM runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404 AS runtime

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ENV DEBIAN_FRONTEND=noninteractive

# --- System packages: ffmpeg (posters/export), git (ComfyUI clone), curl, tini (PID 1), sshd (optional),
#     sox (qwen-tts audio I/O), python3-venv (the voice sidecar's venv) ---
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg git curl ca-certificates tini openssh-server sox python3-venv \
      && rm -rf /var/lib/apt/lists/*

# --- Node 22 runtime (same major used to build the app, for the native better-sqlite3 binding) ---
# Copy the Node binary + npm from the official node:22-bookworm-slim image instead of adding
# NodeSource's apt repo (fewer moving parts, and this base is already Debian/Ubuntu-glibc compatible).
COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:22-bookworm-slim /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && node --version && npm --version

# --- ComfyUI, pinned commit, core nodes plus one pinned custom node pack (SeedVR2, below) ---
# v0.38.0: the first release with Ming-Image support.
ARG COMFYUI_COMMIT=6b747c0428c343e1417219641db93a4fb7cb69ae
RUN git clone https://github.com/Comfy-Org/ComfyUI.git /opt/ComfyUI \
    && cd /opt/ComfyUI \
    && git checkout ${COMFYUI_COMMIT}

# Install ComfyUI's Python requirements WITHOUT letting pip downgrade/replace the base image's
# torch/torchvision/torchaudio (already CUDA 12.8-matched for the host driver). We pin the base
# image's installed versions in a constraints file and additionally strip any torch* line from
# ComfyUI's requirements.txt before installing, belt-and-suspenders.
RUN python3 -c "import torch, torchvision, torchaudio; print(torch.__version__); print(torchvision.__version__); print(torchaudio.__version__)" \
      > /tmp/installed-torch-versions.txt \
    && python3 - <<'PY'
import re
versions = [l.strip() for l in open('/tmp/installed-torch-versions.txt') if l.strip()]
names = ['torch', 'torchvision', 'torchaudio']
with open('/opt/torch-constraints.txt', 'w') as f:
    for name, ver in zip(names, versions):
        f.write(f"{name}=={ver}\n")
PY
RUN grep -viE '^(torch|torchvision|torchaudio)\b' /opt/ComfyUI/requirements.txt > /opt/ComfyUI/requirements.filtered.txt \
    && pip install --no-cache-dir -c /opt/torch-constraints.txt -r /opt/ComfyUI/requirements.filtered.txt \
    && pip install --no-cache-dir "huggingface_hub[hf_xet]" hf_transfer

# --- SeedVR2 node pack (Apache-2.0), the export's opt-in 4K upscale. The only third-party node pack: ComfyUI's own
# SeedVR2 nodes keep every 4K frame in RAM at once and ran out of memory on a 62 GB pod, where this pack streams
# batches. Pinned to the commit the 720p→4K bake-off ran; its models download only with DOWNLOAD_UPSCALE_MODELS.
ARG SEEDVR2_NODES_COMMIT=4490bd1f482e026674543386bb2a4d176da245b9
RUN git clone https://github.com/numz/ComfyUI-SeedVR2_VideoUpscaler.git /opt/ComfyUI/custom_nodes/seedvr2_videoupscaler \
    && cd /opt/ComfyUI/custom_nodes/seedvr2_videoupscaler \
    && git checkout ${SEEDVR2_NODES_COMMIT} \
    && grep -viE '^(torch|torchvision|torchaudio)\b' requirements.txt > requirements.filtered.txt \
    && pip install --no-cache-dir -c /opt/torch-constraints.txt -r requirements.filtered.txt

# --- Voice sidecar (Qwen3-TTS, docker/tts/server.py) in its own venv: qwen-tts pins transformers==4.57.3,
# which must not replace ComfyUI's. --system-site-packages reuses the base CUDA torch; the constraints file
# keeps pip from swapping it, and the check fails the build if it did anyway.
RUN python3 -m venv --system-site-packages /opt/tts-venv \
    && /opt/tts-venv/bin/pip install --no-cache-dir -c /opt/torch-constraints.txt "qwen-tts==0.1.1" \
    && /opt/tts-venv/bin/python -c "import torch, transformers, qwen_tts; print('tts venv', torch.__version__, transformers.__version__)" \
    && /opt/tts-venv/bin/python -c "import torch; want = open('/opt/torch-constraints.txt').readline().strip().split('==')[1]; assert torch.__version__ == want, (torch.__version__, want)"

# --- Studio app (built in the "app" stage) ---
RUN mkdir -p /opt/studio
COPY --from=app /src/app/dist /opt/studio/dist
COPY --from=app /src/app/node_modules /opt/studio/node_modules
COPY --from=app /src/app/package.json /opt/studio/package.json
COPY config/models.json /opt/studio/config/models.json
# LoRA trainer: not in the image (most people never train), installed on first use into /workspace/ai-toolkit by
# app/server/loras/train.ts, from a pinned commit with this locked package list and the base image's torch.
COPY docker/ai-toolkit/requirements.lock.txt /opt/studio/config/ai-toolkit-requirements.lock.txt

# --- Runtime support files ---
COPY docker/extra_model_paths.yaml /opt/ComfyUI/extra_model_paths.yaml.template
COPY docker/download_models.py /opt/download_models.py
COPY docker/start.sh /opt/start.sh
COPY docker/tts/server.py /opt/tts/server.py
COPY docker/comfy_nodes/blockbuster_compat /opt/ComfyUI/custom_nodes/blockbuster_compat
RUN chmod +x /opt/start.sh /opt/download_models.py

ENV DATA_DIR=/workspace/studio \
    MODELS_DIR=/workspace/models \
    COMFY_URL=http://127.0.0.1:8188 \
    TTS_URL=http://127.0.0.1:8190 \
    WEB_DIST=/opt/studio/dist/web \
    MODELS_MANIFEST=/opt/studio/config/models.json \
    AI_TOOLKIT_REQUIREMENTS=/opt/studio/config/ai-toolkit-requirements.lock.txt \
    TORCH_CONSTRAINTS=/opt/torch-constraints.txt \
    PORT=3000 \
    HF_HUB_ENABLE_HF_TRANSFER=1 \
    HF_XET_HIGH_PERFORMANCE=1 \
    HF_XET_CHUNK_CACHE_SIZE_BYTES=0 \
    HF_HOME=/workspace/models/.cache/hf \
    PYTHONUNBUFFERED=1

EXPOSE 3000
EXPOSE 22

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/opt/start.sh"]
