import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createDatabase, defaultDatabasePath, listPeople, PEOPLE, renamePerson } from "./database.js";
import { authzMetrics, identityFromRequest, recordDenied, userList } from "./identity.js";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_PROMPT_TEMPLATES = 30;
const MAX_ANSWER_LENGTH = 20000;
const MAX_NAME_LENGTH = 40;
const CADENCES = new Set(["monthly", "yearly"]);
const ACCENTS = new Set(["violet", "teal", "amber", "rose"]);
const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/favicon.svg", ["favicon.svg", "image/svg+xml"]],
  ["/icon-192.png", ["icon-192.png", "image/png"]],
  ["/icon-512.png", ["icon-512.png", "image/png"]],
  ["/icon-maskable.png", ["icon-maskable.png", "image/png"]],
  ["/apple-touch-icon.png", ["apple-touch-icon.png", "image/png"]],
  ["/manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json; charset=utf-8"]]
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function logError(event, error, request) {
  console.error(JSON.stringify({
    level: "error",
    event,
    method: request.method,
    path: new URL(request.url, "http://localhost").pathname,
    message: error.message
  }));
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  response.end(JSON.stringify(value));
}

// Static files are small and immutable per image: keep them in memory with a gzip copy and a
// content ETag, so browsers revalidate with a 304 instead of downloading them on every load.
// Outside production they are re-read on each request, so edits show up without a restart.
const staticCache = new Map();

function loadStatic(filename) {
  let entry = staticCache.get(filename);
  if (!entry || process.env.NODE_ENV !== "production") {
    const body = readFileSync(join(PUBLIC_DIR, filename));
    entry = {
      body,
      gzip: gzipSync(body),
      etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`
    };
    staticCache.set(filename, entry);
  }
  return entry;
}

function sendStatic(response, pathname, request) {
  const file = STATIC_FILES.get(pathname);
  if (!file) {
    return false;
  }
  const [filename, contentType] = file;
  const { body, gzip, etag } = loadStatic(filename);
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "ETag": etag,
    "Vary": "Accept-Encoding"
  };
  if (request?.headers["if-none-match"] === etag) {
    response.writeHead(304, headers);
    response.end();
    return true;
  }
  const useGzip = /\bgzip\b/.test(request?.headers["accept-encoding"] ?? "");
  if (useGzip) {
    headers["Content-Encoding"] = "gzip";
  }
  headers["Content-Length"] = (useGzip ? gzip : body).length;
  response.writeHead(200, headers);
  response.end(useGzip ? gzip : body);
  return true;
}

// Certificate sign-in (src/identity.js, homelab-docs app-identity.md): the person is the
// certificate's CN. Their user row (entries, prompts, accent) is created on the first visit.
// Each person sees only their own journal, except that user1 (PEOPLE) can also open and write
// user2's; the role (admin or member) changes nothing here.
// password_hash stays from the password era (NOT NULL in existing databases): never checked.
function userFor(database, identity, clock) {
  database.prepare(`
    INSERT INTO users(id, username, password_hash, created_at) VALUES (?, ?, '!certificate', ?)
    ON CONFLICT(username) DO NOTHING
  `).run(randomUUID(), identity.user, clock().toISOString());
  return database.prepare("SELECT id, username, accent FROM users WHERE username = ?")
    .get(identity.user);
}

function requireUser(database, request, clock, env, action) {
  const identity = identityFromRequest(request, env);
  if (!identity) {
    recordDenied({
      reason: "unauthenticated",
      action,
      path: new URL(request.url, "http://localhost").pathname
    });
    throw new HttpError(401, "Open this page with your personal lab certificate.");
  }
  return { ...userFor(database, identity, clock), role: identity.role, identity };
}

function forbid(identity, action, pathname, message) {
  recordDenied({ reason: "forbidden", action, identity, path: pathname });
  throw new HttpError(403, message);
}

function nameInput(value) {
  const name = typeof value === "string" ? value.normalize("NFC").replace(/\s+/g, " ").trim() : "";
  if (name.length < 1 || name.length > MAX_NAME_LENGTH || /[\p{Cc}\p{Cf}<>]/u.test(name)) {
    throw new HttpError(400, `Choose a name of 1 to ${MAX_NAME_LENGTH} characters, without < or >.`);
  }
  return name;
}

function questionText(value) {
  const prompt = typeof value === "string" ? value.trim() : "";
  if (prompt.length === 0 || prompt.length > 300) {
    throw new HttpError(400, "Each question must be between 1 and 300 characters.");
  }
  return prompt;
}

function validCadence(value) {
  if (!CADENCES.has(value)) {
    throw new HttpError(400, "Cadence must be monthly or yearly.");
  }
  return value;
}

function validatePeriod(cadence, value) {
  validCadence(cadence);
  if (typeof value !== "string") {
    throw new HttpError(400, "A journal period is required.");
  }

  const match = cadence === "monthly"
    ? value.match(/^(\d{4})-(\d{2})-01$/)
    : value.match(/^(\d{4})-01-01$/);
  if (!match) {
    throw new HttpError(400, cadence === "monthly"
      ? "Monthly periods must use YYYY-MM-01."
      : "Yearly periods must use YYYY-01-01.");
  }

  const year = Number(match[1]);
  const month = cadence === "monthly" ? Number(match[2]) : 1;
  const date = new Date(Date.UTC(year, month - 1, 1));
  if (year < 1900 || year > 9999 || month < 1 || month > 12 ||
      date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1) {
    throw new HttpError(400, "Journal period is not a valid calendar date.");
  }
  return value;
}

function normalizePrompt(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new HttpError(400, "A JSON object is required.");
  }
  const cadence = validCadence(payload.cadence);
  const prompt = typeof payload.prompt === "string" ? payload.prompt.trim() : "";
  if (prompt.length === 0 || prompt.length > 300) {
    throw new HttpError(400, "Prompt must be between 1 and 300 characters.");
  }
  return { cadence, prompt };
}

function readJson(request) {
  return new Promise((resolveBody, rejectBody) => {
    const contentType = request.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      request.resume();
      rejectBody(new HttpError(415, "Content-Type must be application/json."));
      return;
    }

    const declaredLength = Number(request.headers["content-length"] ?? 0);
    if (declaredLength > MAX_BODY_BYTES) {
      request.resume();
      rejectBody(new HttpError(413, "Request body is too large."));
      return;
    }

    const chunks = [];
    let length = 0;
    let oversized = false;
    request.on("data", (chunk) => {
      length += chunk.length;
      if (length > MAX_BODY_BYTES) {
        if (!oversized) {
          oversized = true;
          request.resume();
          rejectBody(new HttpError(413, "Request body is too large."));
        }
        return;
      }
      if (oversized) {
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (oversized) {
        return;
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        rejectBody(new HttpError(400, "Request body must contain valid JSON."));
      }
    });
    request.on("error", rejectBody);
  });
}

function routeId(pathname, pattern) {
  const match = pathname.match(pattern);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw new HttpError(400, "Resource ID is not valid URL encoding.");
  }
}

function withTransaction(database, callback) {
  database.exec("BEGIN");
  try {
    const value = callback();
    database.exec("COMMIT");
    return value;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function purgeExpiredEntries(database, clock) {
  const cutoff = new Date(clock().getTime() - RETENTION_MS).toISOString();
  return database.prepare(`
    DELETE FROM entries
    WHERE deleted_at IS NOT NULL AND deleted_at <= ?
  `).run(cutoff).changes;
}

function listTemplates(database, userId, cadence = null) {
  const rows = cadence
    ? database.prepare(`
      SELECT id, cadence, prompt, position, created_at, updated_at
      FROM prompt_templates
      WHERE user_id = ? AND cadence = ?
      ORDER BY position, created_at
    `).all(userId, cadence)
    : database.prepare(`
      SELECT id, cadence, prompt, position, created_at, updated_at
      FROM prompt_templates
      WHERE user_id = ?
      ORDER BY cadence, position, created_at
    `).all(userId);
  return rows.map((row) => ({
    id: row.id,
    cadence: row.cadence,
    prompt: row.prompt,
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }));
}

function readEntry(database, row) {
  const answers = database.prepare(`
    SELECT id, prompt, answer, position
    FROM entry_answers
    WHERE entry_id = ?
    ORDER BY position
  `).all(row.id).map((answer) => ({
    id: answer.id,
    prompt: answer.prompt,
    answer: answer.answer,
    position: answer.position
  }));
  return {
    id: row.id,
    cadence: row.cadence,
    periodStart: row.period_start,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    answers
  };
}

function listEntries(database, userId, { cadence = null, deleted = false } = {}) {
  const conditions = [
    "user_id = ?",
    deleted ? "deleted_at IS NOT NULL" : "deleted_at IS NULL"
  ];
  const parameters = [userId];
  if (cadence) {
    conditions.push("cadence = ?");
    parameters.push(cadence);
  }
  const rows = database.prepare(`
    SELECT id, cadence, period_start, created_at, updated_at, deleted_at
    FROM entries
    WHERE ${conditions.join(" AND ")}
    ORDER BY period_start DESC, created_at DESC
  `).all(...parameters);
  return rows.map((row) => readEntry(database, row));
}

function findEntry(database, userId, entryId, { deleted = false } = {}) {
  const row = database.prepare(`
    SELECT id, cadence, period_start, created_at, updated_at, deleted_at
    FROM entries
    WHERE id = ? AND user_id = ? AND ${deleted ? "deleted_at IS NOT NULL" : "deleted_at IS NULL"}
  `).get(entryId, userId);
  return row ? readEntry(database, row) : null;
}

function fileSizeOrZero(path) {
  try {
    return statSync(path).size;
  } catch (error) {
    if (error.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
}

function metricsText(database, dbPath) {
  const queryStart = performance.now();
  database.prepare("SELECT 1").get();
  const queryDuration = (performance.now() - queryStart) / 1000;
  const active = database.prepare(
    "SELECT COUNT(*) AS count FROM entries WHERE deleted_at IS NULL"
  ).get().count;
  const trash = database.prepare(
    "SELECT COUNT(*) AS count FROM entries WHERE deleted_at IS NOT NULL"
  ).get().count;
  const dbSize = dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(dbPath));
  const walSize = dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(`${dbPath}-wal`));
  return [
    "# HELP homelab_journal_entries_active Number of active journal entries.",
    "# TYPE homelab_journal_entries_active gauge",
    `homelab_journal_entries_active ${active}`,
    "# HELP homelab_journal_entries_trash Number of journal entries in recoverable trash.",
    "# TYPE homelab_journal_entries_trash gauge",
    `homelab_journal_entries_trash ${trash}`,
    "# HELP homelab_journal_db_up Whether the journal database is responding.",
    "# TYPE homelab_journal_db_up gauge",
    "homelab_journal_db_up 1",
    "# HELP homelab_journal_db_size_bytes Size of the SQLite database file.",
    "# TYPE homelab_journal_db_size_bytes gauge",
    `homelab_journal_db_size_bytes ${dbSize}`,
    "# HELP homelab_journal_db_wal_size_bytes Size of the SQLite write-ahead log.",
    "# TYPE homelab_journal_db_wal_size_bytes gauge",
    `homelab_journal_db_wal_size_bytes ${walSize}`,
    "# HELP homelab_journal_db_query_duration_seconds Duration of a simple SQLite health query.",
    "# TYPE homelab_journal_db_query_duration_seconds gauge",
    `homelab_journal_db_query_duration_seconds ${queryDuration}`,
    ""
  ].join("\n") + authzMetrics();
}

function sendMetrics(response, database, dbPath) {
  const body = metricsText(database, dbPath);
  response.writeHead(200, {
    "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(body);
}

// Only Prometheus metrics, on their own port (METRICS_PORT) so the user port can stay reachable
// from Traefik only.
export function createMetricsServer(app) {
  return createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    try {
      if (request.method === "GET" && pathname === "/metrics") {
        return sendMetrics(response, app.database, app.dbPath);
      }
      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      logError("metrics_failed", error, request);
      return sendJson(response, 500, { error: "Internal server error." });
    }
  });
}

export function createApp({
  dbPath = defaultDatabasePath(),
  env = process.env,
  clock = () => new Date()
} = {}) {
  const database = createDatabase(dbPath);
  const separateMetrics = Boolean(env.METRICS_PORT);
  purgeExpiredEntries(database, clock);

  // PEOPLE: the certificate names of user1 and user2, in that order ("alice,bob"). Anybody else
  // keeps a private journal of their own and has no name in the app.
  const usernames = [...userList(env.PEOPLE)].slice(0, PEOPLE.length);
  const personOf = (username) => PEOPLE[usernames.indexOf(username)] ?? null;
  // The journals a person may open and write: user1 writes for both, everybody else for themselves.
  const writableFor = (person) => person === "user1"
    ? PEOPLE.filter((_, index) => usernames[index])
    : person ? [person] : [];

  // Whose journal a request reads or changes: the signed-in person's own, or with ?for=user2 the
  // other person's, which only user1 may open.
  function ownerOf(user, url) {
    const target = url.searchParams.get("for");
    if (!target || target === user.person) {
      return user;
    }
    if (!PEOPLE.includes(target)) {
      throw new HttpError(400, "Unknown person.");
    }
    if (!writableFor(user.person).includes(target)) {
      forbid(user.identity, "journal.other", url.pathname, "This journal is private to its person.");
    }
    return userFor(database, { user: usernames[PEOPLE.indexOf(target)] }, clock);
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const { pathname } = url;

      if (request.method === "GET" && pathname === "/healthz") {
        database.prepare("SELECT 1").get();
        return sendJson(response, 200, { status: "ok" });
      }
      if (request.method === "GET" && pathname === "/metrics" && !separateMetrics) {
        return sendMetrics(response, database, dbPath);
      }
      if (request.method === "GET" && pathname === "/api/me") {
        const user = requireUser(database, request, clock, env, "me.read");
        const person = personOf(user.identity.user);
        return sendJson(response, 200, {
          user: { id: user.id, username: user.username, role: user.role, accent: user.accent, person },
          people: listPeople(database),
          writableFor: writableFor(person)
        });
      }
      if (request.method === "GET" && sendStatic(response, pathname, request)) {
        return;
      }

      // Unknown paths answer 404 without asking for a certificate.
      if (!pathname.startsWith("/api/")) {
        return sendJson(response, 404, { error: "Not found." });
      }
      const user = requireUser(database, request, clock, env, "journal.api");
      user.person = personOf(user.identity.user);
      if (request.method === "PUT" && pathname === "/api/me/accent") {
        const payload = await readJson(request);
        if (!ACCENTS.has(payload?.accent)) {
          throw new HttpError(400, "Choose one of the available accent themes.");
        }
        database.prepare("UPDATE users SET accent = ? WHERE id = ?")
          .run(payload.accent, user.id);
        return sendJson(response, 200, { accent: payload.accent });
      }
      // Names: each person changes their own; user1 can change both.
      const renamed = pathname.match(/^\/api\/people\/(user[12])$/);
      if (renamed && request.method === "PUT") {
        if (!writableFor(user.person).includes(renamed[1])) {
          forbid(user.identity, "person.rename", pathname, "You can only change your own name.");
        }
        renamePerson(database, renamed[1], nameInput((await readJson(request))?.name));
        return sendJson(response, 200, { people: listPeople(database) });
      }

      const owner = ownerOf(user, url);
      if (request.method === "GET" && pathname === "/api/templates") {
        const cadence = url.searchParams.get("cadence");
        if (cadence) {
          validCadence(cadence);
        }
        return sendJson(response, 200, {
          templates: listTemplates(database, owner.id, cadence)
        });
      }
      if (request.method === "POST" && pathname === "/api/templates") {
        const { cadence, prompt } = normalizePrompt(await readJson(request));
        const count = database.prepare(`
          SELECT COUNT(*) AS count FROM prompt_templates
          WHERE user_id = ? AND cadence = ?
        `).get(owner.id, cadence).count;
        if (count >= MAX_PROMPT_TEMPLATES) {
          throw new HttpError(400, `A ${cadence} journal can have at most ${MAX_PROMPT_TEMPLATES} prompts.`);
        }
        const position = database.prepare(`
          SELECT COALESCE(MAX(position), -1) + 1 AS position
          FROM prompt_templates WHERE user_id = ? AND cadence = ?
        `).get(owner.id, cadence).position;
        const id = randomUUID();
        const timestamp = clock().toISOString();
        database.prepare(`
          INSERT INTO prompt_templates(id, user_id, cadence, prompt, position, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(id, owner.id, cadence, prompt, position, timestamp, timestamp);
        const template = listTemplates(database, owner.id, cadence).find((item) => item.id === id);
        return sendJson(response, 201, { template });
      }

      const templateId = routeId(pathname, /^\/api\/templates\/([^/]+)$/);
      if (templateId && request.method === "PUT") {
        const payload = await readJson(request);
        const prompt = typeof payload?.prompt === "string" ? payload.prompt.trim() : "";
        if (prompt.length === 0 || prompt.length > 300) {
          throw new HttpError(400, "Prompt must be between 1 and 300 characters.");
        }
        const result = database.prepare(`
          UPDATE prompt_templates SET prompt = ?, updated_at = ?
          WHERE id = ? AND user_id = ?
        `).run(prompt, clock().toISOString(), templateId, owner.id);
        if (result.changes === 0) {
          throw new HttpError(404, "Prompt template not found.");
        }
        const template = database.prepare(`
          SELECT id, cadence, prompt, position, created_at, updated_at
          FROM prompt_templates WHERE id = ? AND user_id = ?
        `).get(templateId, owner.id);
        return sendJson(response, 200, {
          template: {
            id: template.id,
            cadence: template.cadence,
            prompt: template.prompt,
            position: template.position,
            createdAt: template.created_at,
            updatedAt: template.updated_at
          }
        });
      }
      if (templateId && request.method === "DELETE") {
        const result = database.prepare(
          "DELETE FROM prompt_templates WHERE id = ? AND user_id = ?"
        ).run(templateId, owner.id);
        if (result.changes === 0) {
          throw new HttpError(404, "Prompt template not found.");
        }
        return sendJson(response, 200, { deleted: true });
      }

      if (request.method === "GET" && pathname === "/api/entries") {
        const cadence = url.searchParams.get("cadence");
        if (cadence) {
          validCadence(cadence);
        }
        return sendJson(response, 200, {
          entries: listEntries(database, owner.id, { cadence })
        });
      }
      if (request.method === "POST" && pathname === "/api/entries") {
        const payload = await readJson(request);
        const cadence = validCadence(payload?.cadence);
        const periodStart = validatePeriod(cadence, payload?.periodStart);
        purgeExpiredEntries(database, clock);
        // The entry starts with the current prompts (or none); its questions can then be changed
        // on their own, so one month or year can ask different questions from another.
        const templates = listTemplates(database, owner.id, cadence);
        const id = randomUUID();
        const timestamp = clock().toISOString();
        withTransaction(database, () => {
          const existing = database.prepare(`
            SELECT deleted_at FROM entries
            WHERE user_id = ? AND cadence = ? AND period_start = ?
          `).get(owner.id, cadence, periodStart);
          if (existing) {
            throw new HttpError(409, existing.deleted_at
              ? "A deleted entry already exists for this period. Restore it, or delete it for good from the trash."
              : "An entry already exists for this period.");
          }
          database.prepare(`
            INSERT INTO entries(id, user_id, cadence, period_start, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(id, owner.id, cadence, periodStart, timestamp, timestamp);
          const addAnswer = database.prepare(`
            INSERT INTO entry_answers(id, entry_id, prompt, answer, position)
            VALUES (?, ?, ?, '', ?)
          `);
          for (const template of templates) {
            addAnswer.run(randomUUID(), id, template.prompt, template.position);
          }
        });
        const entry = findEntry(database, owner.id, id);
        return sendJson(response, 201, { entry });
      }

      const entryId = routeId(pathname, /^\/api\/entries\/([^/]+)$/);
      if (entryId && request.method === "PUT") {
        // `answers` is the entry's whole list of questions, in order: { id, prompt?, answer } for
        // a saved one (prompt changes its question), { prompt, answer } for a new one. Questions
        // left out are removed from this entry only.
        const payload = await readJson(request);
        if (!Array.isArray(payload?.answers) || payload.answers.length > MAX_PROMPT_TEMPLATES) {
          throw new HttpError(400, `An entry has at most ${MAX_PROMPT_TEMPLATES} questions.`);
        }
        const answers = payload.answers.map((answer) => {
          if (!answer || typeof answer !== "object" || typeof answer.answer !== "string" ||
              answer.answer.length > MAX_ANSWER_LENGTH ||
              (answer.id !== undefined && typeof answer.id !== "string")) {
            throw new HttpError(400, "Each response needs text no longer than 20,000 characters.");
          }
          if (answer.id === undefined && answer.prompt === undefined) {
            throw new HttpError(400, "A new question needs its text.");
          }
          return {
            id: answer.id,
            prompt: answer.prompt === undefined ? null : questionText(answer.prompt),
            answer: answer.answer
          };
        });
        const savedIds = answers.filter((answer) => answer.id !== undefined).map((answer) => answer.id);
        if (new Set(savedIds).size !== savedIds.length) {
          throw new HttpError(400, "An answer may only appear once.");
        }
        withTransaction(database, () => {
          const entry = database.prepare(`
            SELECT id FROM entries
            WHERE id = ? AND user_id = ? AND deleted_at IS NULL
          `).get(entryId, owner.id);
          if (!entry) {
            throw new HttpError(404, "Journal entry not found.");
          }
          const existing = new Set(database.prepare("SELECT id FROM entry_answers WHERE entry_id = ?")
            .all(entryId).map((row) => row.id));
          if (savedIds.some((id) => !existing.has(id))) {
            throw new HttpError(400, "An answer does not belong to this journal entry.");
          }
          const kept = new Set(savedIds);
          const removeAnswer = database.prepare("DELETE FROM entry_answers WHERE id = ? AND entry_id = ?");
          for (const id of existing) {
            if (!kept.has(id)) {
              removeAnswer.run(id, entryId);
            }
          }
          const updateAnswer = database.prepare(`
            UPDATE entry_answers SET prompt = COALESCE(?, prompt), answer = ?, position = ?
            WHERE id = ? AND entry_id = ?
          `);
          const addAnswer = database.prepare(`
            INSERT INTO entry_answers(id, entry_id, prompt, answer, position) VALUES (?, ?, ?, ?, ?)
          `);
          answers.forEach((answer, position) => {
            if (answer.id === undefined) {
              addAnswer.run(randomUUID(), entryId, answer.prompt, answer.answer, position);
            } else {
              updateAnswer.run(answer.prompt, answer.answer, position, answer.id, entryId);
            }
          });
          database.prepare("UPDATE entries SET updated_at = ? WHERE id = ?")
            .run(clock().toISOString(), entryId);
        });
        return sendJson(response, 200, { entry: findEntry(database, owner.id, entryId) });
      }
      if (entryId && request.method === "DELETE") {
        const timestamp = clock().toISOString();
        const result = database.prepare(`
          UPDATE entries SET deleted_at = ?, updated_at = ?
          WHERE id = ? AND user_id = ? AND deleted_at IS NULL
        `).run(timestamp, timestamp, entryId, owner.id);
        if (result.changes === 0) {
          throw new HttpError(404, "Journal entry not found.");
        }
        return sendJson(response, 200, { deleted: true });
      }
      if (request.method === "GET" && pathname === "/api/trash") {
        purgeExpiredEntries(database, clock);
        return sendJson(response, 200, {
          entries: listEntries(database, owner.id, { deleted: true })
        });
      }

      // Delete for good, before the seven days are over. Only from the trash.
      const trashId = routeId(pathname, /^\/api\/trash\/([^/]+)$/);
      if (trashId && request.method === "DELETE") {
        const result = database.prepare(`
          DELETE FROM entries WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL
        `).run(trashId, owner.id);
        if (result.changes === 0) {
          throw new HttpError(404, "Journal entry is not in the trash.");
        }
        return sendJson(response, 200, { deleted: true });
      }

      const restoreId = routeId(pathname, /^\/api\/trash\/([^/]+)\/restore$/);
      if (restoreId && request.method === "POST") {
        purgeExpiredEntries(database, clock);
        const result = database.prepare(`
          UPDATE entries SET deleted_at = NULL, updated_at = ?
          WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL
        `).run(clock().toISOString(), restoreId, owner.id);
        if (result.changes === 0) {
          throw new HttpError(404, "Journal entry is not in recoverable trash.");
        }
        return sendJson(response, 200, {
          entry: findEntry(database, owner.id, restoreId)
        });
      }

      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status >= 500) {
        logError("request_failed", error, request);
      }
      sendJson(response, status, {
        error: status === 500 ? "Internal server error." : error.message
      });
    }
  });

  const maintenanceTimer = setInterval(() => {
    try {
      purgeExpiredEntries(database, clock);
    } catch (error) {
      logError("journal_maintenance_failed", error, { method: "TIMER", url: "/" });
    }
  }, 24 * 60 * 60 * 1000);
  maintenanceTimer.unref();
  server.database = database;
  server.dbPath = dbPath;
  server.on("close", () => {
    clearInterval(maintenanceTimer);
    database.close();
  });

  return server;
}
