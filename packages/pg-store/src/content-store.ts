// A `NoteTextStore` over the `content` table: each note's stored form by note
// id, with its size, mtime and hash, so listing never reads text and the
// indexer never re-hashes an unchanged note. Original data: always on the
// pool. (The server keeps text in git instead; this is for hosts and tests
// that keep it in the database.)

import { storage } from '@somememos/core';
import type { BrainDb } from './db.js';

interface ContentRow {
  note: string;
  size: number;
  mtime: number;
  hash: string;
}

const toEntry = (r: ContentRow): storage.TextEntry => ({
  id: r.note,
  size: r.size,
  mtime: r.mtime,
  hash: r.hash,
});

export class PgTextStore implements storage.NoteTextStore {
  private readonly db: BrainDb;
  private readonly clock: () => number;
  constructor(db: BrainDb, clock: () => number) {
    this.db = db;
    this.clock = clock;
  }

  async list(): Promise<storage.TextEntry[]> {
    const { rows } = await this.db.original<ContentRow>(
      `SELECT note, size, mtime, hash FROM content WHERE brain_id = $1 ORDER BY note`,
      [this.db.brainId],
    );
    return rows.map(toEntry);
  }

  async stat(id: storage.NoteId): Promise<storage.TextEntry | undefined> {
    const { rows } = await this.db.original<ContentRow>(
      `SELECT note, size, mtime, hash FROM content WHERE brain_id = $1 AND note = $2`,
      [this.db.brainId, id],
    );
    return rows[0] ? toEntry(rows[0]) : undefined;
  }

  async read(id: storage.NoteId): Promise<string | undefined> {
    const { rows } = await this.db.original<{ text: string }>(
      `SELECT text FROM content WHERE brain_id = $1 AND note = $2`,
      [this.db.brainId, id],
    );
    return rows[0]?.text;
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
    await this.db.original(
      `INSERT INTO content (brain_id, note, text, size, mtime, hash) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (brain_id, note) DO UPDATE SET text = excluded.text, size = excluded.size,
         mtime = excluded.mtime, hash = excluded.hash`,
      [this.db.brainId, id, stored, entry.size, entry.mtime, entry.hash],
    );
    return entry;
  }

  async remove(id: storage.NoteId): Promise<boolean> {
    const r = await this.db.original(`DELETE FROM content WHERE brain_id = $1 AND note = $2`, [
      this.db.brainId,
      id,
    ]);
    return (r.rowCount ?? 0) > 0;
  }
}
