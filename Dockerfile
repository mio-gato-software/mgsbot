FROM oven/bun:1.5.0 AS base
WORKDIR /app

FROM base AS build
COPY package.json bun.lock ./
# AOT needs the type declarations. The optional Biome and tsc binaries run in CI.
RUN bun install --frozen-lockfile --omit optional
COPY tsconfig.json index.ts ./
COPY src/ ./src/
RUN bun run build && ./mgsbot --help

FROM base AS runner
COPY --from=build /app/mgsbot /usr/local/bin/mgsbot

# Create writable directories and empty runtime data files,
# owned by the unprivileged `bun` user shipped with the base image
RUN mkdir -p .env.d memory/sensory memory/episodes audios logs \
    && echo '[]' > memory/semantic.json \
    && chown -R bun:bun /app

ENV NODE_ENV=production

USER bun

# Verify heartbeat freshness, successful polling, and bounded active turns.
HEALTHCHECK --interval=60s --timeout=10s --retries=3 --start-period=1m \
    CMD ["mgsbot", "--healthcheck"]

CMD ["mgsbot"]
