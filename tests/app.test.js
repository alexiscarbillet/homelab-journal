import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp, createMetricsServer } from "../src/app.js";
import { identityFromRequest, resetAuthzMetrics } from "../src/identity.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// What Traefik's passTLSClientCert middleware sends for a personal certificate.
const cert = (role, user) => encodeURIComponent(`Subject="OU=${role},CN=${user}"`);
const as = (user, role = "member") => ({ "X-Forwarded-Tls-Client-Cert-Info": cert(role, user) });

// fetch keeps connections alive; drop them so close() returns (and the database closes) at once.
function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => closeServer(server));
  return `http://127.0.0.1:${server.address().port}`;
}

async function startApp(t, env = { IDENTITY_REQUIRED: "true" }) {
  const directory = await mkdtemp(join(tmpdir(), "homelab-journal-test-"));
  const dbPath = join(directory, "journal.sqlite");
  let currentTime = new Date("2026-01-01T12:00:00.000Z");
  const server = createApp({ dbPath, env, clock: () => new Date(currentTime) });
  // One hook, in order: hooks run in registration order, and Windows cannot delete an open database.
  t.after(async () => {
    await closeServer(server);
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    server,
    baseUrl,
    advanceTime(milliseconds) {
      currentTime = new Date(currentTime.getTime() + milliseconds);
    }
  };
}

async function request(baseUrl, path, options = {}, identity = {}) {
  const headers = {
    ...(options.body ? { "Content-Type": "application/json" } : {}),
    ...identity,
    ...(options.headers ?? {})
  };
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers });
  const body = response.headers.get("content-type")?.includes("application/json")
    ? await response.json()
    : await response.text();
  return { response, body };
}

async function addTemplate(baseUrl, identity, cadence = "monthly", prompt = "What mattered?") {
  const result = await request(baseUrl, "/api/templates", {
    method: "POST",
    body: JSON.stringify({ cadence, prompt })
  }, identity);
  assert.equal(result.response.status, 201);
  return result.body.template;
}

async function addEntry(baseUrl, identity, cadence = "monthly", periodStart = "2026-01-01") {
  return request(baseUrl, "/api/entries", {
    method: "POST",
    body: JSON.stringify({ cadence, periodStart })
  }, identity);
}

test("identity: parses Traefik's header, rejects devices and look-alikes", () => {
  const env = { IDENTITY_REQUIRED: "true" };
  const req = (value) => ({ headers: value === undefined ? {} : { "x-forwarded-tls-client-cert-info": value } });
  assert.deepEqual(identityFromRequest(req(cert("admin", "alice")), env), { role: "admin", user: "alice" });
  assert.equal(identityFromRequest(req(encodeURIComponent('Subject="CN=device1"')), env), null);
  assert.equal(identityFromRequest(req(cert("root", "alice")), env), null);
  assert.equal(identityFromRequest(req(undefined), { ...env, DEV_IDENTITY: "admin:alice" }), null);
  assert.deepEqual(identityFromRequest(req(undefined), { DEV_IDENTITY: "member:bob" }),
    { role: "member", user: "bob" });
});

test("serves the page to anyone but keeps journal APIs to personal certificates", async (t) => {
  resetAuthzMetrics();
  const { baseUrl } = await startApp(t);
  const page = await request(baseUrl, "/");
  const entries = await request(baseUrl, "/api/entries");
  const device = await request(baseUrl, "/api/me", {}, {
    "X-Forwarded-Tls-Client-Cert-Info": encodeURIComponent('Subject="CN=device1"')
  });
  const metrics = await request(baseUrl, "/metrics");

  assert.equal(page.response.status, 200);
  assert.match(page.body, /Your journal/);
  assert.doesNotMatch(page.body, /password/i);
  assert.equal(entries.response.status, 401);
  assert.equal(device.response.status, 401);
  assert.match(metrics.body,
    /homelab_authz_denied_total\{reason="unauthenticated",action="journal.api",user="",role=""\} 1/);
});

test("password sign-in is gone", async (t) => {
  const { baseUrl } = await startApp(t);
  for (const [method, path] of [["POST", "/api/login"], ["POST", "/api/logout"], ["GET", "/api/setup"]]) {
    const result = await request(baseUrl, path, { method }, as("alice"));
    assert.equal(result.response.status, 404, path);
  }
});

test("creates each person's journal on first visit and keeps accents separate", async (t) => {
  const { baseUrl } = await startApp(t);
  const setAccent = await request(baseUrl, "/api/me/accent", {
    method: "PUT",
    body: JSON.stringify({ accent: "teal" })
  }, as("alice", "admin"));
  const alice = await request(baseUrl, "/api/me", {}, as("alice", "admin"));
  const bob = await request(baseUrl, "/api/me", {}, as("bob"));
  const aliceAgain = await request(baseUrl, "/api/me", {}, as("alice", "admin"));

  assert.equal(setAccent.response.status, 200);
  assert.equal(alice.body.user.username, "alice");
  assert.equal(alice.body.user.role, "admin");
  assert.equal(alice.body.user.accent, "teal");
  assert.equal(bob.body.user.role, "member");
  assert.equal(bob.body.user.accent, "violet");
  assert.equal(aliceAgain.body.user.id, alice.body.user.id);
});

test("keeps prompts per person and snapshots them into dated entries", async (t) => {
  const { baseUrl } = await startApp(t);
  const monthlyTemplate = await addTemplate(baseUrl, as("alice"), "monthly", "What did I learn?");
  await addTemplate(baseUrl, as("alice"), "yearly", "What am I proud of?");
  const bobTemplates = await request(baseUrl, "/api/templates", {}, as("bob"));
  const withoutPrompts = await addEntry(baseUrl, as("bob"));
  const created = await addEntry(baseUrl, as("alice"));
  const entryId = created.body.entry.id;

  assert.deepEqual(bobTemplates.body.templates, []);
  assert.equal(withoutPrompts.response.status, 201);
  assert.deepEqual(withoutPrompts.body.entry.answers, []);
  assert.deepEqual(created.body.entry.answers.map((answer) => answer.prompt), ["What did I learn?"]);

  const updateTemplate = await request(baseUrl, `/api/templates/${monthlyTemplate.id}`, {
    method: "PUT",
    body: JSON.stringify({ prompt: "What changed?" })
  }, as("alice"));
  const updateAnswer = await request(baseUrl, `/api/entries/${entryId}`, {
    method: "PUT",
    body: JSON.stringify({
      answers: [{ id: created.body.entry.answers[0].id, answer: "I learned to pause." }]
    })
  }, as("alice"));
  const saved = await request(baseUrl, "/api/entries?cadence=monthly", {}, as("alice"));

  assert.equal(updateTemplate.response.status, 200);
  assert.equal(updateAnswer.response.status, 200);
  assert.equal(saved.body.entries[0].answers[0].prompt, "What did I learn?");
  assert.equal(saved.body.entries[0].answers[0].answer, "I learned to pause.");
});

test("isolates entries, even from an admin certificate", async (t) => {
  const { baseUrl } = await startApp(t);
  await addTemplate(baseUrl, as("bob"));
  const created = await addEntry(baseUrl, as("bob"));

  const adminEntries = await request(baseUrl, "/api/entries", {}, as("alice", "admin"));
  const adminUpdate = await request(baseUrl, `/api/entries/${created.body.entry.id}`, {
    method: "PUT",
    body: JSON.stringify({ answers: [] })
  }, as("alice", "admin"));
  const adminDelete = await request(baseUrl, `/api/entries/${created.body.entry.id}`, {
    method: "DELETE"
  }, as("alice", "admin"));
  const bobEntries = await request(baseUrl, "/api/entries", {}, as("bob"));

  assert.deepEqual(adminEntries.body.entries, []);
  assert.equal(adminUpdate.response.status, 404);
  assert.equal(adminDelete.response.status, 404);
  assert.equal(bobEntries.body.entries.length, 1);
});

test("soft deletes, restores, and purges entries after seven days", async (t) => {
  const { baseUrl, advanceTime } = await startApp(t);
  const alice = as("alice");
  await addTemplate(baseUrl, alice);
  const created = await addEntry(baseUrl, alice);
  const id = created.body.entry.id;

  const deleted = await request(baseUrl, `/api/entries/${id}`, { method: "DELETE" }, alice);
  const trashed = await request(baseUrl, "/api/trash", {}, alice);
  const restored = await request(baseUrl, `/api/trash/${id}/restore`, { method: "POST" }, alice);
  assert.equal(deleted.response.status, 200);
  assert.equal(trashed.body.entries.length, 1);
  assert.equal(restored.body.entry.deletedAt, null);

  await request(baseUrl, `/api/entries/${id}`, { method: "DELETE" }, alice);
  advanceTime(7 * DAY_MS);
  const expiredTrash = await request(baseUrl, "/api/trash", {}, alice);
  const expiredRestore = await request(baseUrl, `/api/trash/${id}/restore`, { method: "POST" }, alice);
  assert.deepEqual(expiredTrash.body.entries, []);
  assert.equal(expiredRestore.response.status, 404);
});

test("validates cadence, dates, prompts, and answer ownership", async (t) => {
  const { baseUrl } = await startApp(t);
  const alice = as("alice");
  await addTemplate(baseUrl, alice);

  const invalidDate = await addEntry(baseUrl, alice, "monthly", "2026-02-30");
  const invalidCadence = await request(baseUrl, "/api/templates", {
    method: "POST",
    body: JSON.stringify({ cadence: "weekly", prompt: "How was it?" })
  }, alice);
  const created = await addEntry(baseUrl, alice, "monthly", "2026-02-01");
  const foreignAnswer = await request(baseUrl, `/api/entries/${created.body.entry.id}`, {
    method: "PUT",
    body: JSON.stringify({ answers: [{ id: "another-entry-answer", answer: "private" }] })
  }, alice);

  assert.equal(invalidDate.response.status, 400);
  assert.equal(invalidCadence.response.status, 400);
  assert.equal(foreignAnswer.response.status, 400);
});

test("deletes an entry for good from the trash, and only from the trash", async (t) => {
  const { baseUrl } = await startApp(t);
  const alice = as("alice");
  await addTemplate(baseUrl, alice);
  const created = await addEntry(baseUrl, alice);
  const id = created.body.entry.id;

  const notInTrash = await request(baseUrl, `/api/trash/${id}`, { method: "DELETE" }, alice);
  await request(baseUrl, `/api/entries/${id}`, { method: "DELETE" }, alice);
  const otherPerson = await request(baseUrl, `/api/trash/${id}`, { method: "DELETE" }, as("bob"));
  const deleted = await request(baseUrl, `/api/trash/${id}`, { method: "DELETE" }, alice);
  const trash = await request(baseUrl, "/api/trash", {}, alice);
  const restore = await request(baseUrl, `/api/trash/${id}/restore`, { method: "POST" }, alice);
  const again = await addEntry(baseUrl, alice);

  assert.equal(notInTrash.response.status, 404);
  assert.equal(otherPerson.response.status, 404);
  assert.equal(deleted.response.status, 200);
  assert.deepEqual(trash.body.entries, []);
  assert.equal(restore.response.status, 404);
  assert.equal(again.response.status, 201, "the period is free again");
});

test("each entry's questions can change without touching the prompts or other entries", async (t) => {
  const { baseUrl } = await startApp(t);
  const alice = as("alice");
  await addTemplate(baseUrl, alice, "monthly", "What mattered?");
  await addTemplate(baseUrl, alice, "monthly", "What did I learn?");
  const january = (await addEntry(baseUrl, alice, "monthly", "2026-01-01")).body.entry;
  const [mattered, learned] = january.answers;

  const updated = await request(baseUrl, `/api/entries/${january.id}`, {
    method: "PUT",
    body: JSON.stringify({ answers: [
      { prompt: "What did the snow bring?", answer: "Quiet." },
      { id: learned.id, prompt: "What did I learn in January?", answer: "Patience." }
    ] })
  }, alice);
  const emptyQuestion = await request(baseUrl, `/api/entries/${january.id}`, {
    method: "PUT",
    body: JSON.stringify({ answers: [{ prompt: "  ", answer: "" }] })
  }, alice);
  const february = (await addEntry(baseUrl, alice, "monthly", "2026-02-01")).body.entry;
  const templates = await request(baseUrl, "/api/templates?cadence=monthly", {}, alice);

  assert.equal(updated.response.status, 200);
  assert.deepEqual(updated.body.entry.answers.map(({ prompt, answer }) => [prompt, answer]), [
    ["What did the snow bring?", "Quiet."],
    ["What did I learn in January?", "Patience."]
  ]);
  assert.ok(!updated.body.entry.answers.some(({ id }) => id === mattered.id), "the left-out question is removed");
  assert.equal(emptyQuestion.response.status, 400);
  assert.deepEqual(february.answers.map(({ prompt }) => prompt), ["What mattered?", "What did I learn?"]);
  assert.deepEqual(templates.body.templates.map(({ prompt }) => prompt), ["What mattered?", "What did I learn?"]);
});

test("user1 writes in both journals, user2 only in their own; names are editable", async (t) => {
  resetAuthzMetrics();
  const { baseUrl } = await startApp(t, { IDENTITY_REQUIRED: "true", PEOPLE: "alice,bob" });
  const alice = as("alice", "admin");
  const bob = as("bob");

  const aliceMe = await request(baseUrl, "/api/me", {}, alice);
  const bobMe = await request(baseUrl, "/api/me", {}, bob);
  const carolMe = await request(baseUrl, "/api/me", {}, as("carol"));
  assert.equal(aliceMe.body.user.person, "user1");
  assert.deepEqual(aliceMe.body.writableFor, ["user1", "user2"]);
  assert.equal(bobMe.body.user.person, "user2");
  assert.deepEqual(bobMe.body.writableFor, ["user2"]);
  assert.equal(carolMe.body.user.person, null);
  assert.deepEqual(carolMe.body.writableFor, []);
  assert.deepEqual(aliceMe.body.people, [{ id: "user1", name: "User 1" }, { id: "user2", name: "User 2" }]);

  // user1 writes bob's journal: prompts, an entry and its answer, all in bob's journal.
  await addTemplate(baseUrl, alice, "yearly", "Best moment?");
  const forBob = await request(baseUrl, "/api/templates?for=user2", {
    method: "POST",
    body: JSON.stringify({ cadence: "yearly", prompt: "What made you laugh?" })
  }, alice);
  const entry = await request(baseUrl, "/api/entries?for=user2", {
    method: "POST",
    body: JSON.stringify({ cadence: "yearly", periodStart: "2026-01-01" })
  }, alice);
  const answered = await request(baseUrl, `/api/entries/${entry.body.entry.id}?for=user2`, {
    method: "PUT",
    body: JSON.stringify({ answers: [{ id: entry.body.entry.answers[0].id, answer: "The trip." }] })
  }, alice);
  const bobEntries = await request(baseUrl, "/api/entries", {}, bob);
  const aliceEntries = await request(baseUrl, "/api/entries", {}, alice);
  assert.equal(forBob.response.status, 201);
  assert.deepEqual(entry.body.entry.answers.map(({ prompt }) => prompt), ["What made you laugh?"]);
  assert.equal(answered.response.status, 200);
  assert.equal(bobEntries.body.entries[0].answers[0].answer, "The trip.");
  assert.deepEqual(aliceEntries.body.entries, []);

  // user2 and anybody else stay out of user1's journal.
  const bobReads = await request(baseUrl, "/api/entries?for=user1", {}, bob);
  const carolReads = await request(baseUrl, "/api/entries?for=user2", {}, as("carol"));
  const unknown = await request(baseUrl, "/api/entries?for=user3", {}, alice);
  assert.equal(bobReads.response.status, 403);
  assert.equal(carolReads.response.status, 403);
  assert.equal(unknown.response.status, 400);

  // Names: each their own, user1 both; nobody else.
  const rename = (who, person, name) => request(baseUrl, `/api/people/${person}`, {
    method: "PUT", body: JSON.stringify({ name })
  }, who);
  assert.equal((await rename(bob, "user2", "Robin")).response.status, 200);
  assert.equal((await rename(bob, "user1", "Nope")).response.status, 403);
  assert.equal((await rename(as("carol"), "user2", "Nope")).response.status, 403);
  assert.equal((await rename(alice, "user1", "<b>")).response.status, 400);
  const renamed = await rename(alice, "user2", "  Robin   B  ");
  assert.deepEqual(renamed.body.people, [{ id: "user1", name: "User 1" }, { id: "user2", name: "Robin B" }]);

  const metrics = await request(baseUrl, "/metrics");
  assert.match(metrics.body, /homelab_authz_denied_total\{reason="forbidden",action="journal.other",user="bob",role="member"\} 1/);
  assert.match(metrics.body, /homelab_authz_denied_total\{reason="forbidden",action="person.rename",user="bob",role="member"\} 1/);
});

test("exposes health and database metrics without user labels", async (t) => {
  const { baseUrl } = await startApp(t);
  await request(baseUrl, "/api/me", {}, as("alice"));
  const health = await request(baseUrl, "/healthz");
  const metrics = await request(baseUrl, "/metrics");

  assert.deepEqual(health.body, { status: "ok" });
  assert.match(metrics.body, /homelab_journal_db_up 1/);
  assert.match(metrics.body, /homelab_journal_db_size_bytes [1-9]\d*/);
  assert.match(metrics.body, /homelab_journal_db_wal_size_bytes \d+/);
  assert.match(metrics.body, /homelab_journal_db_query_duration_seconds \d/);
  assert.doesNotMatch(metrics.body, /alice/);
});

test("with METRICS_PORT, /metrics is only on the metrics server", async (t) => {
  const { server, baseUrl } = await startApp(t, { IDENTITY_REQUIRED: "true", METRICS_PORT: "9464" });
  const metricsUrl = await listen(createMetricsServer(server), t);
  const onAppPort = await request(baseUrl, "/metrics");
  const onMetricsPort = await request(metricsUrl, "/metrics");
  const pageOnMetricsPort = await request(metricsUrl, "/");

  assert.equal(onAppPort.response.status, 404);
  assert.equal(onMetricsPort.response.status, 200);
  assert.match(onMetricsPort.body, /homelab_journal_db_up 1/);
  assert.equal(pageOnMetricsPort.response.status, 404);
});

test("the page can be installed: its icon, manifest and images resolve", async (t) => {
  const { baseUrl: base } = await startApp(t);
  const page = await (await fetch(`${base}/`)).text();
  const linked = [...page.matchAll(/<link rel="(?:icon|apple-touch-icon|manifest)" href="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(linked.length, 3);
  const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json();
  for (const path of [...linked, ...manifest.icons.map((icon) => icon.src)]) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type"), /^(image\/|application\/manifest\+json)/, path);
    await response.arrayBuffer();
  }
});
