import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export function defaultDatabasePath() {
  return process.env.DB_PATH || join(process.cwd(), "data", "journal.sqlite");
}

export function createDatabase(dbPath = defaultDatabasePath()) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }

  const database = new DatabaseSync(dbPath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      password_hash TEXT NOT NULL DEFAULT '!certificate', -- unused since certificate sign-in
      accent TEXT NOT NULL DEFAULT 'violet'
        CHECK(accent IN ('violet', 'teal', 'amber', 'rose')),
      created_at TEXT NOT NULL
    ) STRICT;

    -- Password sessions, replaced by certificate sign-in (src/identity.js).
    DROP TABLE IF EXISTS sessions;

    CREATE TABLE IF NOT EXISTS prompt_templates (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      cadence TEXT NOT NULL CHECK(cadence IN ('monthly', 'yearly')),
      prompt TEXT NOT NULL CHECK(length(trim(prompt)) BETWEEN 1 AND 300),
      position INTEGER NOT NULL CHECK(position >= 0),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS entries (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      cadence TEXT NOT NULL CHECK(cadence IN ('monthly', 'yearly')),
      period_start TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      UNIQUE(user_id, cadence, period_start)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS entry_answers (
      id TEXT PRIMARY KEY,
      entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      prompt TEXT NOT NULL,
      answer TEXT NOT NULL DEFAULT '',
      position INTEGER NOT NULL CHECK(position >= 0)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS templates_owner_idx
      ON prompt_templates(user_id, cadence, position);
    CREATE INDEX IF NOT EXISTS entries_owner_idx
      ON entries(user_id, cadence, period_start);
    CREATE INDEX IF NOT EXISTS entries_trash_idx ON entries(deleted_at);
    CREATE INDEX IF NOT EXISTS answers_entry_idx
      ON entry_answers(entry_id, position);
  `);
  return database;
}
