// Test-only: a frozen copy of the version 1 schema (sqlite-store 0.6.x:
// events schema 1 with the optional `content` table, index schema 2), to
// build version 1 files for the conversion tests. Never change it: it is
// what version 1 files on disk look like. All data written with it in tests
// is invented.

import type { Database } from './database.js';

export const V1_EVENTS_DDL = `
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE user_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE events (
  seq    INTEGER PRIMARY KEY,
  id     TEXT NOT NULL UNIQUE,
  kind   TEXT NOT NULL,
  item   TEXT NOT NULL,
  time   INTEGER NOT NULL,
  client TEXT NOT NULL,
  target TEXT
);
CREATE INDEX events_kind_seq ON events (kind, seq);

CREATE TABLE changes (
  seq     INTEGER PRIMARY KEY,
  id      TEXT NOT NULL UNIQUE,
  time    INTEGER NOT NULL,
  client  TEXT NOT NULL,
  message TEXT,
  op      TEXT
);
CREATE INDEX changes_time ON changes (time, seq);
CREATE INDEX changes_op ON changes (op, time);

CREATE TABLE change_paths (
  change_seq INTEGER NOT NULL REFERENCES changes (seq),
  path       TEXT NOT NULL,
  PRIMARY KEY (change_seq, path)
) WITHOUT ROWID;
CREATE INDEX change_paths_path ON change_paths (path, change_seq);
`;

export const V1_CONTENT_DDL = `
CREATE TABLE IF NOT EXISTS content (
  path  TEXT PRIMARY KEY,
  text  TEXT NOT NULL,
  size  INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  hash  TEXT NOT NULL
) WITHOUT ROWID;
`;

/** The parts of index schema 2 the conversion reads (and a scores table, to show it is dropped). */
export const V1_INDEX_DDL = `
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE links (
  source   TEXT NOT NULL,
  target   TEXT NOT NULL,
  dangling INTEGER NOT NULL,
  display  TEXT,
  PRIMARY KEY (source, target)
) WITHOUT ROWID;
CREATE INDEX links_target ON links (target, source);

CREATE TABLE scores (
  item      TEXT NOT NULL,
  kind      TEXT NOT NULL,
  half_life TEXT NOT NULL,
  log_score REAL NOT NULL,
  PRIMARY KEY (item, kind, half_life)
) WITHOUT ROWID;
`;

export interface V1Event {
  readonly id: string;
  readonly kind: 'read' | 'edit' | 'mention' | 'rename';
  readonly item: string;
  readonly to?: string;
  readonly time: number;
  readonly client: string;
}

export interface V1ChangeRow {
  readonly id: string;
  readonly time: number;
  readonly client: string;
  readonly message: string | null;
  readonly op: string | null;
  readonly paths: readonly string[];
}

export interface V1Brain {
  readonly events: readonly V1Event[];
  readonly changes?: readonly V1ChangeRow[];
  /** Rows of the `content` table, when the host kept text in it (the web app). */
  readonly content?: readonly { path: string; text: string; mtime: number }[];
  readonly userMeta?: Readonly<Record<string, string>>;
}

/** Writes a version 1 `events.sqlite` into an empty database. */
export function writeV1Events(db: Database, brain: V1Brain): void {
  db.exec(V1_EVENTS_DDL);
  if (brain.content) db.exec(V1_CONTENT_DDL);
  db.transaction(() => {
    db.run(`INSERT INTO meta (key, value) VALUES ('schema_version', '1')`);
    for (const e of brain.events) {
      db.run(
        `INSERT INTO events (id, kind, item, time, client, target) VALUES (:id, :kind, :item, :time, :client, :target)`,
        {
          id: e.id,
          kind: e.kind,
          item: e.item,
          time: e.time,
          client: e.client,
          target: e.to ?? null,
        },
      );
    }
    for (const c of brain.changes ?? []) {
      const { lastInsertRowid } = db.run(
        `INSERT INTO changes (id, time, client, message, op) VALUES (:id, :time, :client, :message, :op)`,
        { id: c.id, time: c.time, client: c.client, message: c.message, op: c.op },
      );
      for (const path of [...new Set(c.paths)].sort()) {
        db.run(`INSERT INTO change_paths (change_seq, path) VALUES (:seq, :path)`, {
          seq: lastInsertRowid,
          path,
        });
      }
    }
    for (const row of brain.content ?? []) {
      db.run(
        `INSERT INTO content (path, text, size, mtime, hash) VALUES (:path, :text, :size, :mtime, 'v1-hash')`,
        {
          path: row.path,
          text: row.text,
          size: new TextEncoder().encode(row.text).length,
          mtime: row.mtime,
        },
      );
    }
    for (const [key, value] of Object.entries(brain.userMeta ?? {})) {
      db.run(`INSERT INTO user_meta (key, value) VALUES (:key, :value)`, { key, value });
    }
  });
}

/** Writes a version 1 era `index.sqlite` (schema 2) holding dangling links with their display text. */
export function writeV1Index(
  db: Database,
  dangling: readonly { source: string; key: string; display: string }[],
): void {
  db.exec(V1_INDEX_DDL);
  db.run(`INSERT INTO meta (key, value) VALUES ('schema_version', '2')`);
  for (const d of dangling) {
    db.run(
      `INSERT INTO links (source, target, dangling, display) VALUES (:source, :target, 1, :display)`,
      { source: d.source, target: d.key, display: d.display },
    );
  }
  db.run(`INSERT INTO scores VALUES ('memos/kettle.md', 'read', 'day', 1.5)`);
}
