import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/app.js";
import { createDatabase, createLocalUser, resetLocalPassword } from "../src/database.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const PASSWORD = "correct horse battery staple";

async function startApp(t, users = []) {
  const directory = await mkdtemp(join(tmpdir(), "homelab-journal-test-"));
  const dbPath = join(directory, "journal.sqlite");
  const database = createDatabase(dbPath);
  for (const username of users) {
    await createLocalUser(database, username, PASSWORD);
  }
  database.close();

  let currentTime = new Date("2026-01-01T12:00:00.000Z");
  const server = createApp({
    dbPath,
    clock: () => new Date(currentTime),
    secureCookie: false
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await rm(directory, { recursive: true, force: true });
  });

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    dbPath,
    advanceTime(milliseconds) {
      currentTime = new Date(currentTime.getTime() + milliseconds);
    }
  };
}

async function request(baseUrl, path, options = {}, cookie = null) {
  const headers = {
    ...(options.body ? { "Content-Type": "application/json" } : {}),
    ...(options.headers ?? {})
  };
  if (cookie) {
    headers.Cookie = cookie;
  }
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers });
  const body = response.headers.get("content-type")?.includes("application/json")
    ? await response.json()
    : await response.text();
  return { response, body };
}

async function signIn(baseUrl, username) {
  const result = await request(baseUrl, "/api/login", {
    method: "POST",
    body: JSON.stringify({ username, password: PASSWORD })
  });
  assert.equal(result.response.status, 200);
  const setCookie = result.response.headers.get("set-cookie");
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  return setCookie.split(";")[0];
}

async function addTemplate(baseUrl, cookie, cadence = "monthly", prompt = "What mattered?") {
  const result = await request(baseUrl, "/api/templates", {
    method: "POST",
    body: JSON.stringify({ cadence, prompt })
  }, cookie);
  assert.equal(result.response.status, 201);
  return result.body.template;
}

async function addEntry(baseUrl, cookie, cadence = "monthly", periodStart = "2026-01-01") {
  return request(baseUrl, "/api/entries", {
    method: "POST",
    body: JSON.stringify({ cadence, periodStart })
  }, cookie);
}

test("serves the login page while keeping journal APIs private", async (t) => {
  const { baseUrl } = await startApp(t);
  const setup = await request(baseUrl, "/api/setup");
  const page = await request(baseUrl, "/");
  const entries = await request(baseUrl, "/api/entries");

  assert.deepEqual(setup.body, { accountSetupRequired: true });
  assert.equal(page.response.status, 200);
  assert.match(page.body, /Your journal/);
  assert.equal(entries.response.status, 401);
});

test("authenticates local users and keeps accent preferences separate", async (t) => {
  const { baseUrl } = await startApp(t, ["alex", "spouse"]);
  const alexCookie = await signIn(baseUrl, "alex");
  const setAccent = await request(baseUrl, "/api/me/accent", {
    method: "PUT",
    body: JSON.stringify({ accent: "teal" })
  }, alexCookie);
  const alex = await request(baseUrl, "/api/me", {}, alexCookie);
  const spouseCookie = await signIn(baseUrl, "spouse");
  const spouse = await request(baseUrl, "/api/me", {}, spouseCookie);
  const logout = await request(baseUrl, "/api/logout", { method: "POST" }, alexCookie);
  const signedOut = await request(baseUrl, "/api/me", {}, alexCookie);

  assert.equal(setAccent.response.status, 200);
  assert.equal(alex.body.user.accent, "teal");
  assert.equal(spouse.body.user.accent, "violet");
  assert.equal(logout.body.loggedOut, true);
  assert.equal(signedOut.response.status, 401);
});

test("keeps prompts per user and snapshots them into dated entries", async (t) => {
  const { baseUrl } = await startApp(t, ["alex", "spouse"]);
  const alexCookie = await signIn(baseUrl, "alex");
  const monthlyTemplate = await addTemplate(baseUrl, alexCookie, "monthly", "What did I learn?");
  await addTemplate(baseUrl, alexCookie, "yearly", "What am I proud of?");
  const spouseCookie = await signIn(baseUrl, "spouse");
  const spouseTemplates = await request(baseUrl, "/api/templates", {}, spouseCookie);
  const missingPrompt = await addEntry(baseUrl, spouseCookie);
  const created = await addEntry(baseUrl, alexCookie);
  const entryId = created.body.entry.id;

  assert.deepEqual(spouseTemplates.body.templates, []);
  assert.equal(missingPrompt.response.status, 400);
  assert.deepEqual(created.body.entry.answers.map((answer) => answer.prompt), ["What did I learn?"]);

  const updateTemplate = await request(baseUrl, `/api/templates/${monthlyTemplate.id}`, {
    method: "PUT",
    body: JSON.stringify({ prompt: "What changed?" })
  }, alexCookie);
  const updateAnswer = await request(baseUrl, `/api/entries/${entryId}`, {
    method: "PUT",
    body: JSON.stringify({
      answers: [{ id: created.body.entry.answers[0].id, answer: "I learned to pause." }]
    })
  }, alexCookie);
  const saved = await request(baseUrl, `/api/entries?cadence=monthly`, {}, alexCookie);

  assert.equal(updateTemplate.response.status, 200);
  assert.equal(updateAnswer.response.status, 200);
  assert.equal(saved.body.entries[0].answers[0].prompt, "What did I learn?");
  assert.equal(saved.body.entries[0].answers[0].answer, "I learned to pause.");
});

test("isolates entries and rejects access to another user's entry", async (t) => {
  const { baseUrl } = await startApp(t, ["alex", "spouse"]);
  const alexCookie = await signIn(baseUrl, "alex");
  await addTemplate(baseUrl, alexCookie);
  const created = await addEntry(baseUrl, alexCookie);
  const spouseCookie = await signIn(baseUrl, "spouse");

  const spouseEntries = await request(baseUrl, "/api/entries", {}, spouseCookie);
  const privateEntry = await request(baseUrl, `/api/entries/${created.body.entry.id}`, {}, spouseCookie);
  const unauthorizedDelete = await request(baseUrl, `/api/entries/${created.body.entry.id}`, {
    method: "DELETE"
  }, spouseCookie);

  assert.deepEqual(spouseEntries.body.entries, []);
  assert.equal(privateEntry.response.status, 404);
  assert.equal(unauthorizedDelete.response.status, 404);
});

test("password reset revokes existing sessions", async (t) => {
  const { baseUrl, dbPath } = await startApp(t, ["alex"]);
  const cookie = await signIn(baseUrl, "alex");
  const database = createDatabase(dbPath);
  await resetLocalPassword(database, "alex", "a-new-and-unique-secret");
  database.close();

  const oldSession = await request(baseUrl, "/api/me", {}, cookie);
  const oldPassword = await request(baseUrl, "/api/login", {
    method: "POST",
    body: JSON.stringify({ username: "alex", password: PASSWORD })
  });
  const newPassword = await request(baseUrl, "/api/login", {
    method: "POST",
    body: JSON.stringify({ username: "alex", password: "a-new-and-unique-secret" })
  });

  assert.equal(oldSession.response.status, 401);
  assert.equal(oldPassword.response.status, 401);
  assert.equal(newPassword.response.status, 200);
});

test("soft deletes, restores, and purges entries after seven days", async (t) => {
  const { baseUrl, advanceTime } = await startApp(t, ["alex"]);
  const cookie = await signIn(baseUrl, "alex");
  await addTemplate(baseUrl, cookie);
  const created = await addEntry(baseUrl, cookie);
  const id = created.body.entry.id;

  const deleted = await request(baseUrl, `/api/entries/${id}`, { method: "DELETE" }, cookie);
  const trashed = await request(baseUrl, "/api/trash", {}, cookie);
  const restored = await request(baseUrl, `/api/trash/${id}/restore`, { method: "POST" }, cookie);
  assert.equal(deleted.response.status, 200);
  assert.equal(trashed.body.entries.length, 1);
  assert.equal(restored.body.entry.deletedAt, null);

  await request(baseUrl, `/api/entries/${id}`, { method: "DELETE" }, cookie);
  advanceTime(7 * DAY_MS);
  const renewedCookie = await signIn(baseUrl, "alex");
  const expiredTrash = await request(baseUrl, "/api/trash", {}, renewedCookie);
  const expiredRestore = await request(baseUrl, `/api/trash/${id}/restore`, { method: "POST" }, renewedCookie);
  assert.deepEqual(expiredTrash.body.entries, []);
  assert.equal(expiredRestore.response.status, 404);
});

test("validates cadence, dates, prompts, and answer ownership", async (t) => {
  const { baseUrl } = await startApp(t, ["alex"]);
  const cookie = await signIn(baseUrl, "alex");
  const noPrompt = await addEntry(baseUrl, cookie, "monthly", "2026-02-01");
  assert.equal(noPrompt.response.status, 400);
  await addTemplate(baseUrl, cookie);

  const invalidDate = await addEntry(baseUrl, cookie, "monthly", "2026-02-30");
  const invalidCadence = await request(baseUrl, "/api/templates", {
    method: "POST",
    body: JSON.stringify({ cadence: "weekly", prompt: "How was it?" })
  }, cookie);
  const created = await addEntry(baseUrl, cookie, "monthly", "2026-02-01");
  const foreignAnswer = await request(baseUrl, `/api/entries/${created.body.entry.id}`, {
    method: "PUT",
    body: JSON.stringify({ answers: [{ id: "another-entry-answer", answer: "private" }] })
  }, cookie);

  assert.equal(invalidDate.response.status, 400);
  assert.equal(invalidCadence.response.status, 400);
  assert.equal(foreignAnswer.response.status, 400);
});

test("exposes health and database metrics without user labels", async (t) => {
  const { baseUrl } = await startApp(t, ["alex"]);
  const health = await request(baseUrl, "/healthz");
  const metrics = await request(baseUrl, "/metrics");

  assert.deepEqual(health.body, { status: "ok" });
  assert.match(metrics.body, /homelab_journal_db_up 1/);
  assert.match(metrics.body, /homelab_journal_db_size_bytes [1-9]\d*/);
  assert.match(metrics.body, /homelab_journal_db_wal_size_bytes \d+/);
  assert.match(metrics.body, /homelab_journal_db_query_duration_seconds \d/);
  assert.doesNotMatch(metrics.body, /alex|spouse/);
});
