// The SQLite schema of an offline client's two databases (PLAN.md section 4,
// "Sidecar layout", "Identity: permanent ids and names"). Plain tables and
// ordinary SQL only, so a Postgres implementation can mirror it (with a brain
// id on every row).
//
// - The original-data database (`events.sqlite` in the CLI): the event log
//   (events and name entries), change records, the names-revision history,
//   durable meta and, in a host that keeps note text in SQLite (the web app),
//   the `content` table. A version 1 file is converted in place on open
//   (./upgrade.ts); any other version it doesn't know is an error
//   (`MigrationRequiredError`). Nothing in it is ever dropped.
// - The derived database (`index.sqlite` in the CLI). A schema version it
//   doesn't know means its tables are dropped and recreated empty, to be
//   rebuilt.

import { storage } from '@somememos/core';
import type { Db } from './db.js';

/**
 * Bump when `events.sqlite` changes shape; add a conversion from every older
 * version. 2: identity by permanent id (name entries in place of rename
 * records, change records by note id, the names-revision history, text by id).
 */
export const EVENTS_SCHEMA_VERSION = 2;
/**
 * Bump when `index.sqlite` changes shape; old index files are then rebuilt.
 * 2: `links.display` and `burst_last`. 3: keyed by note id (`links.display`
 * dropped: a dangling target's name is in the name table).
 */
export const INDEX_SCHEMA_VERSION = 3;

/** Internal key in each file's `meta` table. */
export const SCHEMA_VERSION_KEY = 'schema_version';

const META_TABLES = `
-- Internal settings of this file (schema version, names head, the v1 conversion record).
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

-- Meta that callers store (Stores.meta / Stores.indexMeta).
CREATE TABLE IF NOT EXISTS user_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;
`;

/**
 * The version 2 original-data tables (without `meta`/`user_meta`). Index
 * names differ from version 1's, so a converted file can keep the version 1
 * tables beside them (renamed `v1_*`).
 */
export const EVENTS_DATA_SCHEMA = `
-- The event log: events and name entries, one sequence and one id space.
CREATE TABLE events (
  seq      INTEGER PRIMARY KEY,   -- local arrival order; rows are never deleted
  id       TEXT NOT NULL UNIQUE,  -- globally unique; a known id is skipped
  kind     TEXT NOT NULL,         -- 'read' | 'edit' | 'mention' | 'name'
  item     TEXT NOT NULL,         -- event: the note id; name entry: the named object's id (record.id)
  time     INTEGER NOT NULL,      -- Unix seconds, when it happened
  client   TEXT NOT NULL,
  -- Name entries only (NULL for events): the name record and its state.
  op       TEXT,                  -- 'create' | 'rename' | 'move' | 'retarget' | 'delete' | 'merge'
  object   TEXT,                  -- 'note' | 'folder' | 'link'
  parent   TEXT,                  -- the folder id, or NULL (unplaced or deleted)
  name     TEXT,
  target   TEXT,                  -- a link's note id
  into_id  TEXT,                  -- a merge's surviving id
  state    TEXT,                  -- 'pending' | 'accepted' | 'rejected'
  mutation INTEGER,               -- the server's mutation number, once accepted
  reason   TEXT                   -- why it was rejected
);
CREATE INDEX log_kind_seq ON events (kind, seq);
CREATE INDEX log_names ON events (kind, state, mutation, seq);

-- The change log: one record per commit.
CREATE TABLE changes (
  seq         INTEGER PRIMARY KEY,
  id          TEXT NOT NULL UNIQUE,
  time        INTEGER NOT NULL,
  client      TEXT NOT NULL,
  message     TEXT,
  op          TEXT,
  conflict_of TEXT                -- a conflict copy's original note id, or NULL
);
CREATE INDEX change_log_time ON changes (time, seq);
CREATE INDEX change_log_op ON changes (op, time);

CREATE TABLE change_notes (
  change_seq INTEGER NOT NULL REFERENCES changes (seq),
  note       TEXT NOT NULL,       -- a note id the change touched
  PRIMARY KEY (change_seq, note)
) WITHOUT ROWID;
CREATE INDEX change_notes_note ON change_notes (note, change_seq);

-- The local names-revision history (storage.NameStore). The head is in meta.
CREATE TABLE name_revisions (
  revision        INTEGER PRIMARY KEY,  -- only ever grows; never reused
  parent_revision INTEGER NOT NULL,     -- 0 or a smaller stored revision
  entry           TEXT NOT NULL,        -- the log entry the record came from
  op              TEXT NOT NULL,        -- the name record, as in events
  item            TEXT NOT NULL,
  object          TEXT NOT NULL,
  parent          TEXT,
  name            TEXT,
  target          TEXT,
  into_id         TEXT
);
`;

/**
 * Note text in stored form, by note id, for hosts whose text store is a
 * table (the web app). Created on first use, beside the event log, because
 * the text is original data. The CLI keeps visible text in files and never
 * creates it.
 */
export const CONTENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS content (
  id    TEXT PRIMARY KEY,   -- the note id
  text  TEXT NOT NULL,      -- the stored form, byte for byte as written
  size  INTEGER NOT NULL,   -- UTF-8 bytes
  mtime INTEGER NOT NULL,   -- Unix seconds
  hash  TEXT                -- storage.contentHash(text); NULL until known (after a v1 conversion)
) WITHOUT ROWID;
`;

const INDEX_SCHEMA = `
${META_TABLES}

CREATE TABLE notes (
  id           TEXT PRIMARY KEY,  -- the note id
  path         TEXT NOT NULL,     -- its current path as the index pass last saw it
  title        TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  mtime        INTEGER NOT NULL,
  role         TEXT NOT NULL,     -- 'memo' | 'dated' | 'source' | 'blog' | 'guide'
  date         TEXT               -- YYYY-MM-DD for dated notes and dated blog posts
) WITHOUT ROWID;
CREATE INDEX notes_role ON notes (role);

CREATE TABLE links (
  source   TEXT NOT NULL,         -- the linking note's id
  target   TEXT NOT NULL,         -- the linked note's id
  dangling INTEGER NOT NULL,      -- 1 when the target is unplaced
  PRIMARY KEY (source, target)
) WITHOUT ROWID;
CREATE INDEX links_target ON links (target, source);

-- One row per section (the preamble, then one per '##' heading).
CREATE TABLE sections (
  id          INTEGER PRIMARY KEY,
  note        TEXT NOT NULL,      -- the note id
  idx         INTEGER NOT NULL,   -- position in the note; the public id is '<note>#<idx>'
  title       TEXT NOT NULL,      -- the note's title
  heading     TEXT,               -- NULL for the preamble
  body        TEXT NOT NULL,
  start_line  INTEGER NOT NULL,
  end_line    INTEGER NOT NULL,
  title_len   INTEGER NOT NULL,   -- field lengths in tokens, for BM25F
  heading_len INTEGER NOT NULL,
  body_len    INTEGER NOT NULL,
  UNIQUE (note, idx)
);

-- The term index: counts and positions, never scores.
CREATE TABLE postings (
  term       TEXT NOT NULL,
  section    INTEGER NOT NULL REFERENCES sections (id),
  title_tf   INTEGER NOT NULL,
  heading_tf INTEGER NOT NULL,
  body_tf    INTEGER NOT NULL,
  positions  BLOB NOT NULL,       -- storage.encodePositions: varint gaps, title then heading then body
  PRIMARY KEY (term, section)
) WITHOUT ROWID;
CREATE INDEX postings_section ON postings (section);

-- TimeScore log scores per (note id, kind, half-life), unweighted. No row: no events.
CREATE TABLE scores (
  item      TEXT NOT NULL,
  kind      TEXT NOT NULL,
  half_life TEXT NOT NULL,
  log_score REAL NOT NULL,
  PRIMARY KEY (item, kind, half_life)
) WITHOUT ROWID;

-- The burst rule's state: the last counted event time per (note id, kind).
CREATE TABLE burst_last (
  item TEXT NOT NULL,
  kind TEXT NOT NULL,
  time INTEGER NOT NULL,          -- Unix seconds
  PRIMARY KEY (item, kind)
) WITHOUT ROWID;
`;

/** The tables of the index file, in an order safe to delete from. */
export const INDEX_TABLES = [
  'postings',
  'sections',
  'links',
  'notes',
  'scores',
  'burst_last',
  'user_meta',
];

export function userTables(db: Db): string[] {
  return db
    .all<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
    )
    .map((r) => r.name);
}

export function schemaVersion(db: Db): string | undefined {
  return db.get<{ value: string }>(`SELECT value FROM meta WHERE key = :key`, {
    key: SCHEMA_VERSION_KEY,
  })?.value;
}

export function setSchemaVersion(db: Db, version: number): void {
  db.run(
    `INSERT INTO meta (key, value) VALUES (:key, :value)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    { key: SCHEMA_VERSION_KEY, value: String(version) },
  );
}

/**
 * The schema version of an original-data database: null for an empty file
 * (no tables yet). Throws `MigrationRequiredError` for a file that is not a
 * somememos event log. Reads only.
 */
export function eventsVersionOf(db: Db): number | null {
  const tables = userTables(db);
  if (tables.length === 0) return null;
  const version = tables.includes('meta') ? schemaVersion(db) : undefined;
  if (version === undefined || !/^[1-9][0-9]*$/.test(version)) {
    throw new storage.MigrationRequiredError(
      `${db.location} is not a somememos event log (it has no schema version). Nothing was changed.`,
    );
  }
  return Number(version);
}

/** Creates the version 2 tables in an empty original-data database. Call inside a transaction. */
export function createEventsSchema(db: Db): void {
  db.exec(META_TABLES);
  db.exec(EVENTS_DATA_SCHEMA);
  setSchemaVersion(db, EVENTS_SCHEMA_VERSION);
}

/** The error for a version this code cannot open or convert. */
export function unknownEventsVersion(db: Db, version: number): Error {
  return new storage.MigrationRequiredError(
    `${db.location} has event log schema version ${version}, but this somememos uses version ${EVENTS_SCHEMA_VERSION}. ` +
      `A migration is required; nothing was changed. The event log is original data: back it up and upgrade somememos, never delete it.`,
  );
}

/**
 * Creates the index's tables in a new file. An index file with another (or
 * no) schema version, or any file when `force` is set, is derived data: its
 * tables are dropped and recreated empty. Returns true when the file was
 * (re)created.
 */
export function ensureIndexSchema(db: Db, options: { readonly force?: boolean } = {}): boolean {
  return db.transaction(() => {
    const tables = userTables(db);
    if (tables.length > 0) {
      const version = tables.includes('meta') ? schemaVersion(db) : undefined;
      if (version === String(INDEX_SCHEMA_VERSION) && !options.force) return false;
      for (const name of tables) db.exec(`DROP TABLE IF EXISTS "${name.replaceAll('"', '""')}"`);
    }
    db.exec(INDEX_SCHEMA);
    setSchemaVersion(db, INDEX_SCHEMA_VERSION);
    return true;
  });
}
