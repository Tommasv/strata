FROM node:24-slim AS base
WORKDIR /app

FROM base AS clients
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates postgresql-common \
    && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
    && apt-get install -y --no-install-recommends mariadb-client postgresql-client-18 \
    && rm -rf /var/lib/apt/lists/*

FROM clients AS toolchain
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

FROM toolchain AS dev
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-fund --no-audit
COPY . .

FROM dev AS build
RUN npm run build

FROM build AS standalone-build
RUN node scripts/standalone.js

FROM scratch AS standalone
COPY --from=standalone-build /app/dist/standalone/*.tar.gz /

FROM toolchain AS prod-deps
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --no-fund --no-audit

FROM clients AS runtime
LABEL org.opencontainers.image.title="Strata" \
    org.opencontainers.image.description="A local database studio with one-click database states and a query advisor." \
    org.opencontainers.image.source="https://github.com/Tommasv/strata" \
    org.opencontainers.image.licenses="MIT" \
    org.opencontainers.image.version="0.10.2"
ENV NODE_ENV=production \
    STRATA_DATA_DIR=/app/data \
    STRATA_CONNECTIONS=/app/data/connections.local.yaml \
    STRATA_PORT=80 \
    STRATA_LISTEN_HOST=0.0.0.0
WORKDIR /opt/strata
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json connections.example.yaml ./
COPY docker/entrypoint.sh /usr/local/bin/strata-entrypoint
RUN mkdir -p /app/data \
    && chown node:node /app/data \
    && printf '#!/bin/sh\nexec strata-entrypoint node /opt/strata/dist/server/cli.js "$@"\n' > /usr/local/bin/strata \
    && chmod +x /usr/local/bin/strata /usr/local/bin/strata-entrypoint
EXPOSE 80
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=10 \
    CMD node -e "fetch('http://127.0.0.1:' + process.env.STRATA_PORT + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["strata-entrypoint"]
CMD ["node", "/opt/strata/dist/server/main.js"]
