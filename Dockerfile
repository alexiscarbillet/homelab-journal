FROM node:24-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54

ENV NODE_ENV=production \
    PORT=8080 \
    DB_PATH=/data/journal.sqlite \
    COOKIE_SECURE=true

WORKDIR /app

# Runtime dependencies: OpenTelemetry tracing (tracing.mjs). Installed before npm is removed below.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Runtime needs only node: drop npm/npx/corepack/yarn (their bundled packages, e.g. node-tar,
# were the Trivy HIGH findings) and apply Alpine security updates. Admin scripts run with node,
# e.g. `node scripts/manage-user.js` instead of `npm run user`.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg

RUN mkdir -p /data && chown 1000:1000 /data

COPY --chown=1000:1000 server.js tracing.mjs ./
COPY --chown=1000:1000 src ./src
COPY --chown=1000:1000 public ./public
COPY --chown=1000:1000 scripts ./scripts

USER 1000:1000

EXPOSE 8080
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# tracing.mjs is a no-op unless OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is set (Helm chart).
CMD ["node", "--import", "./tracing.mjs", "server.js"]
