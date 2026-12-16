# One Dockerfile, two targets: the worker (also runs migrations) and the dashboard.
FROM node:24-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@11.10.0
WORKDIR /app

FROM base AS source
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig*.json ./
COPY packages packages
COPY apps apps
COPY services services
RUN pnpm install --frozen-lockfile

FROM source AS worker
# The final cut and its quality check; the fonts draw Vietnamese subtitles.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-noto-core && rm -rf /var/lib/apt/lists/*
# Used when LLM_BACKEND=claude-code.
RUN npm install -g @anthropic-ai/claude-code@2.1.332
RUN pnpm turbo run build --filter=@yelio/worker...
RUN mkdir -p /data/storage && chown node /data/storage
ENV NODE_ENV=production
USER node
CMD ["node", "apps/worker/dist/main.js"]

FROM source AS web-build
# Next bakes rewrite destinations in at build time.
ENV API_URL=http://api:8080 NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @yelio/dashboard build

FROM node:24-slim AS web
WORKDIR /app
COPY --from=web-build /app/apps/dashboard/.next/standalone ./
COPY --from=web-build /app/apps/dashboard/.next/static ./apps/dashboard/.next/static
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3010 NEXT_TELEMETRY_DISABLED=1
USER node
EXPOSE 3010
CMD ["node", "apps/dashboard/server.js"]
