FROM node:24-alpine

ENV NODE_ENV=production \
    PORT=8080 \
    DB_PATH=/data/journal.sqlite \
    COOKIE_SECURE=true

WORKDIR /app

RUN mkdir -p /data && chown 1000:1000 /data

COPY --chown=1000:1000 package.json server.js ./
COPY --chown=1000:1000 src ./src
COPY --chown=1000:1000 public ./public
COPY --chown=1000:1000 scripts ./scripts

USER 1000:1000

EXPOSE 8080
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
