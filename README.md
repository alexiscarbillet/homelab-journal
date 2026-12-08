# homelab-journal

Private monthly and yearly journal with per-user themes, prompt templates, and
recoverable entries.

## Features

- One private journal per person, signed in by their household client certificate
  (no passwords): each person can only view and change their own journal.
- Create monthly and yearly entries from that user's cadence-specific prompt
  templates. Entries keep a snapshot of the prompts used when they were
  created.
- Edit answers and choose a personal accent theme.
- Move entries to trash, restore them during the seven-day retention window,
  then permanently purge expired entries.
- Store data in SQLite with write-ahead logging.

## Run locally

Requires Node.js 24 or newer. No package install is needed.

In the homelab, Traefik checks the household client certificate and passes its
name (CN) and role (OU) to the app; `src/identity.js` (the same file in every
homelab app) reads them only when `IDENTITY_REQUIRED=true`. A person's journal
is created on their first visit. Locally, pretend to be someone instead:

```sh
DEV_IDENTITY=member:alice npm start
```

Open [http://localhost:8080](http://localhost:8080). The default database is
`./data/journal.sqlite`; set `PORT`, `HOST`, or `DB_PATH` to override the
server port, bind address, or database file location. With `METRICS_PORT`
set, `/metrics` is served only on that port.

Run the API tests with `npm test`.

The GitHub Actions workflow runs syntax checks and the test suite, then builds
the Docker image. Publishing that image to the private registry and verifying
its in-toto provenance are part of the remaining deployment work.

## API and operations

- `GET /healthz` checks service/database health; `GET /metrics` exposes
  aggregate entry/trash counts and database availability, size, WAL size, and
  query duration without user labels, plus `homelab_authz_denied_total`
  (API calls without a personal certificate).
- `GET /api/me` returns the signed-in person. Journal APIs require a personal
  certificate (401 otherwise).
- `GET/POST /api/templates`, `PUT/DELETE /api/templates/:id` manage the
  signed-in user's monthly and yearly prompts.
- `GET/POST /api/entries`, `PUT/DELETE /api/entries/:id` list and manage that
  user's dated entries.
- `GET /api/trash` and `POST /api/trash/:id/restore` manage recoverable
  entries.

The container runs as UID/GID `1000:1000`, listens on port `8080`, and stores
the database under `/data`. Mount persistent storage at `/data`. Only Traefik
may reach the app port: the identity header is trusted because of that network
policy (homelab `homelab-app` chart, `identity.enabled`). Logs are structured JSON and do
not include journal answers or prompt text. SQLite contents are not encrypted
by the app itself; protect the storage with host encryption and encrypted
backups.

## Remaining

- Publish the tested image to the private registry and add/verify its
  provenance attestation.
- Add the SQLite database to encrypted backups and complete a restore drill.
- Validate the interface and accessibility on supported desktop and mobile
  browsers before storing real journal entries.

## Tracing

The image starts with `node --import ./tracing.mjs server.js`. `tracing.mjs` (the same file in
every homelab app) loads OpenTelemetry only when `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set,
which the `homelab-app` chart does (`tracing.enabled`, on by default). It then traces every
incoming request except `/healthz` and `/metrics` as a child of Traefik's span, and every outgoing
`fetch()`, and sends the spans to VictoriaTraces (OTLP/protobuf). Without the variable, for
example with `npm start` on a laptop, it does nothing. The OpenTelemetry packages are the only
runtime dependencies (`package-lock.json`); CI scans them and the image with Trivy. Details:
homelab-docs `docs/observability.md#traces`.
