// A `NoteTextStore` over the `content` table of the original-data database
// (PLAN.md section 4, "Stored text and visible text"; section 6, "Web app":
// the browser keeps a full copy of the brain). Each row holds one note's
// stored form under its note id, with its size, mtime and hash, so listing
// never reads text and the indexer never re-hashes an unchanged note. A row
// converted from version 1 has no hash until it is written again (hashing is
// asynchronous and the conversion is one synchronous transaction); its entry
// then has no `hash` and the indexer hashes the text it reads.

import { storage } from '@somememos/core';
import type { Db } from './db.js';

interface ContentRow {
  id: string;
  size: number;
  mtime: number;
  hash: string | null;
}

const toEntry = (r: ContentRow): storage.TextEntry =>
  r.hash === null
    ? { id: r.id, size: r.size, mtime: r.mtime }
    : { id: r.id, size: r.size, mtime: r.mtime, hash: r.hash };

export class SqliteNoteTextStore implements storage.NoteTextStore {
  private readonly db: Db;
  private readonly clock: () => number;
  constructor(db: Db, clock: () => number) {
    this.db = db;
    this.clock = clock;
  }

  list(): storage.TextEntry[] {
    return this.db
      .all<ContentRow>(`SELECT id, size, mtime, hash FROM content ORDER BY id`)
      .map(toEntry);
  }

  stat(id: storage.NoteId): storage.TextEntry | undefined {
    const row = this.db.get<ContentRow>(
      `SELECT id, size, mtime, hash FROM content WHERE id = :id`,
      { id },
    );
    return row ? toEntry(row) : undefined;
  }

  read(id: storage.NoteId): string | undefined {
    return this.db.get<{ text: string }>(`SELECT text FROM content WHERE id = :id`, { id })?.text;
  }

  async write(
    id: storage.NoteId,
    stored: string,
    options?: storage.TextWriteOptions,
  ): Promise<storage.TextEntry> {
    if (typeof id !== 'string' || id === '') throw new RangeError('id must be non-empty');
    if (typeof stored !== 'string') throw new TypeError('text must be a string');
    const entry = {
      id,
      size: storage.utf8Length(stored),
      mtime: options?.mtime ?? this.clock(),
      hash: await storage.contentHash(stored),
    };
    this.db.run(
      `INSERT INTO content (id, text, size, mtime, hash) VALUES (:id, :text, :size, :mtime, :hash)
       ON CONFLICT (id) DO UPDATE SET text = excluded.text, size = excluded.size,
         mtime = excluded.mtime, hash = excluded.hash`,
      { id, text: stored, size: entry.size, mtime: entry.mtime, hash: entry.hash },
    );
    return entry;
  }

  remove(id: storage.NoteId): boolean {
    return this.db.run(`DELETE FROM content WHERE id = :id`, { id }).changes > 0;
  }
}
