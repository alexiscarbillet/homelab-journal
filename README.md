# homelab-journal

Private monthly and yearly journal with per-user themes, prompt templates, and
recoverable entries.

## Features

- Separate local accounts; each user can only view and change their own journal.
- Create monthly and yearly entries from that user's cadence-specific prompt
  templates. Entries keep a snapshot of the prompts used when they were
  created.
- Edit answers and choose a personal accent theme.
- Move entries to trash, restore them during the seven-day retention window,
  then permanently purge expired entries.
- Store data in SQLite with write-ahead logging. Passwords are stored as
  scrypt hashes; sessions use random, hashed tokens in the database.

## Run locally

Requires Node.js 24 or newer. No package install is needed.

Create separate accounts before signing in. The password must be 12-256
characters; account creation and password resets are local CLI operations,
not public signup routes.

```sh
JOURNAL_USER_PASSWORD='use-a-unique-secret-of-your-own' npm run user -- add alex
JOURNAL_USER_PASSWORD='use-a-different-secret-of-your-own' npm run user -- add spouse
npm start
```

Open [http://localhost:8080](http://localhost:8080). The default database is
`./data/journal.sqlite`; set `PORT`, `HOST`, or `DB_PATH` to override the
server port, bind address, or database file location. In production, the
container sets `COOKIE_SECURE=true` so the session cookie is only sent over
HTTPS.

Reset a password and revoke that user's active sessions with:

```sh
JOURNAL_USER_PASSWORD='new-unique-secret-of-your-own' npm run user -- password alex
```

Run the API tests with `npm test`.

The GitHub Actions workflow runs syntax checks and the test suite, then builds
the Docker image. Publishing that image to the private registry and verifying
its in-toto provenance are part of the remaining deployment work.

## API and operations

- `GET /healthz` checks service/database health; `GET /metrics` exposes
  aggregate entry/trash counts and database availability, size, WAL size, and
  query duration without user labels.
- `POST /api/login`, `POST /api/logout`, and `GET /api/me` manage local
  sessions. Journal APIs require authentication.
- `GET/POST /api/templates`, `PUT/DELETE /api/templates/:id` manage the
  signed-in user's monthly and yearly prompts.
- `GET/POST /api/entries`, `PUT/DELETE /api/entries/:id` list and manage that
  user's dated entries.
- `GET /api/trash` and `POST /api/trash/:id/restore` manage recoverable
  entries.

The container runs as UID/GID `1000:1000`, listens on port `8080`, and stores
the database under `/data`. Mount persistent storage at `/data`. The app has
no public account creation; also restrict access at the trusted network/Ingress
layer and enforce the homelab's mTLS policy. Logs are structured JSON and do
not include journal answers or prompt text. SQLite contents are not encrypted
by the app itself; protect the storage with host encryption and encrypted
backups.

## Remaining

- Deploy through GitOps behind mTLS and verify secure-cookie behavior through
  the ingress.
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
