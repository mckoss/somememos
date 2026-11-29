// Test helpers: a pool on the test database, in a schema of its own per test
// file, and brain fixtures. Test-only (excluded from the build).
//
// The Postgres tests run only when SOMEMEMOS_TEST_DATABASE_URL is set (see
// scripts/dev-postgres.sh); otherwise they are skipped. Nothing here touches
// a database unless that variable is set.

import { randomUUID } from 'node:crypto';
import { names, storage } from '@somememos/core';
import pg from 'pg';
import { afterAll, describe, it } from 'vitest';
import { query } from './db.js';
import { createPgStores, createPgTextStore } from './stores.js';

export const TEST_DATABASE_URL = process.env.SOMEMEMOS_TEST_DATABASE_URL || undefined;

export const SKIP_MESSAGE =
  'Postgres tests skipped: SOMEMEMOS_TEST_DATABASE_URL is not set ' +
  '(start one with packages/pg-store/scripts/dev-postgres.sh)';

/** Registers `fn`'s tests when the test database is configured, else one skipped test saying why. */
export function describePg(name: string, fn: () => void): void {
  if (TEST_DATABASE_URL) {
    describe(name, fn);
  } else {
    describe(name, () => {
      it.skip(SKIP_MESSAGE, () => {});
    });
  }
}

let warned = false;
/** Logs the skip message once per test file when there is no test database. */
export function warnIfSkipped(): void {
  if (!TEST_DATABASE_URL && !warned) {
    warned = true;
    console.warn(SKIP_MESSAGE);
  }
}

const schemas: string[] = [];
const pools: pg.Pool[] = [];

/** A fresh schema name for this test file. */
export function newSchemaName(): string {
  const name = `somememos_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  schemas.push(name);
  return name;
}

/** Schemas created (or being created) by this test file, by name. */
const created = new Map<string, Promise<void>>();

/** Postgres error codes a racing `CREATE SCHEMA IF NOT EXISTS` can raise. */
const SCHEMA_RACE_CODES = new Set(['23505', '42P06']);

/**
 * Creates `schema` once per test file. Several concurrent
 * `CREATE SCHEMA IF NOT EXISTS` statements race in Postgres (one fails with
 * a unique violation on `pg_namespace`), so the first call creates it and
 * every other waits for that; a race with another process is retried.
 */
function ensureSchema(pool: pg.Pool, schema: string): Promise<void> {
  let done = created.get(schema);
  if (!done) {
    done = (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
          return;
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (!SCHEMA_RACE_CODES.has(code ?? '') || attempt >= 5) throw error;
        }
      }
    })();
    created.set(schema, done);
    done.catch(() => created.delete(schema));
  }
  return done;
}

/** A pool on the test database whose search_path is `schema` (created if missing). */
export async function poolFor(schema: string, max = 10): Promise<pg.Pool> {
  if (!TEST_DATABASE_URL) throw new Error(SKIP_MESSAGE);
  const pool = new pg.Pool({
    connectionString: TEST_DATABASE_URL,
    max,
    options: `-c search_path=${schema}`,
  });
  pools.push(pool);
  await ensureSchema(pool, schema);
  return pool;
}

let shared: Promise<pg.Pool> | undefined;
/** The test file's shared pool, in its own schema. */
export function testPool(): Promise<pg.Pool> {
  shared ??= poolFor(newSchemaName(), 20);
  return shared;
}

if (TEST_DATABASE_URL) {
  afterAll(async () => {
    const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
    await Promise.allSettled(pools.splice(0).map((p) => p.end()));
    await admin.connect();
    try {
      for (const schema of schemas.splice(0)) {
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        created.delete(schema);
      }
    } finally {
      await admin.end();
    }
  });
}

/** A fresh brain id. */
export function newBrainId(prefix = 'brain'): string {
  return `${prefix}-${randomUUID()}`;
}

/** Every table with a brain id, in an order safe to delete from. */
export const BRAIN_TABLES = [
  'postings',
  'sections',
  'links',
  'notes',
  'scores',
  'burst_last',
  'index_meta',
  'index_state',
  'change_notes',
  'change_paths',
  'changes',
  'events',
  'name_revisions',
  'brain_meta',
  'content',
  'content_v1',
  'note_versions',
  'note_versions_v1',
  'v1_dangling_names',
  'brains',
];

/** Deletes every row of a brain. */
export async function deleteBrain(pool: pg.Pool, brainId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const table of BRAIN_TABLES) {
      await client.query(`DELETE FROM ${table} WHERE brain_id = $1`, [brainId]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Every row of a brain in every table, as text, for comparing before and
 * after. Generated section ids are left out (they are not part of the data).
 */
export async function snapshotBrain(pool: pg.Pool, brainId: string): Promise<string> {
  const out: Record<string, string[]> = {};
  for (const table of BRAIN_TABLES) {
    const generated = table === 'sections' ? `'id'` : table === 'postings' ? `'section'` : `'-'`;
    const { rows } = await query<{ r: string }>(
      pool,
      `SELECT (to_jsonb(t) - ${generated})::text AS r FROM ${table} t WHERE brain_id = $1 ORDER BY 1`,
      [brainId],
    );
    out[table] = rows.map((row) => row.r);
  }
  return JSON.stringify(out);
}

const NOW = 1_800_000_000;

/** A note id for invented noise data: `n_` and 16 id characters from `key`. */
function noiseId(prefix: 'n' | 'f', key: string): string {
  return `${prefix}_${key
    .replace(/[^0-9a-hjkmnp-tv-z]/g, '')
    .padEnd(16, '0')
    .slice(0, 16)}`;
}

/**
 * Fills a brain with data that overlaps what the conformance suite writes
 * (the same entry ids, note ids, terms and meta keys), so a query that
 * forgets its brain id changes its results, and returns its snapshot.
 */
export async function populateNoiseBrain(pool: pg.Pool, brainId: string): Promise<string> {
  const s = await createPgStores({ pool, brainId, now: () => NOW });
  // The suite's own ids (`testId`): x, y, z, alpha … and the notes-and-links ones.
  const notes = ['x', 'y', 'z', 'a1pha', 'beta', 'a', 'b', 'c', 'garden', '0ne', 'tw0'].map((k) =>
    noiseId('n', k),
  );
  const ids = [
    'a',
    'b',
    'c',
    'd',
    'e',
    'p1',
    'p2',
    'ea',
    'eb',
    ...Array.from({ length: 30 }, (_, i) => `e${i}`),
  ];
  await s.events.append(
    ids.map((id, i): storage.LogInput =>
      i % 7 === 3
        ? {
            id,
            kind: 'name',
            record: names.createNoteRecord(
              notes[i % notes.length] as string,
              names.ROOT_FOLDER_ID,
              `noise ${i}`,
            ),
            time: NOW - i,
            client: 'noise',
            ...(i % 2 ? { mutation: i } : {}),
          }
        : {
            id,
            kind: (['read', 'edit', 'mention'] as const)[i % 3] as 'read',
            item: notes[i % notes.length] as string,
            time: NOW - 100 - i,
            client: 'noise',
          },
    ),
  );
  await s.events.settleNames([{ id: 'ea', state: 'rejected', reason: 'name-taken' }]);
  await s.events.appendChanges(
    ['c1', 'c2', 'x'].map((id, i) => ({
      id,
      time: NOW - 10 * i,
      client: 'noise',
      message: 'update noise',
      op: 'update',
      notes: notes.slice(0, 3),
      conflictOf: i === 1 ? (notes[4] as string) : null,
    })),
  );
  const record = names.createFolderRecord(noiseId('f', 'mem0s'), names.ROOT_FOLDER_ID, 'memos');
  await s.names.advance({
    fromHead: 0,
    revisions: [
      { revision: 1, parent: 0, entry: 'ea', record },
      { revision: 2, parent: 1, entry: 'eb', record: { ...record, op: 'rename', name: 'Memos' } },
    ],
    head: 2,
  });
  await s.meta.set('k', 'noise');
  await s.meta.set('client', 'noise');
  await s.indexMeta.set('k', 'noise');
  await s.indexMeta.set('scan', 'noise');
  for (const [i, id] of notes.slice(0, 6).entries()) {
    await s.notes.upsertNote({
      id,
      path: `memos/noise-${i}.md`,
      title: 'Noise',
      contentHash: 'noise',
      mtime: NOW,
      role: 'memo',
      date: null,
    });
    await s.notes.replaceLinks(id, [
      { target: notes[7] as string, dangling: true },
      { target: notes[8] as string, dangling: true },
      { target: notes[0] as string, dangling: false },
    ]);
    await s.terms.replaceSections(id, 'Harbor lantern', [
      { heading: null, body: 'maple compost harbor lantern planting quartz pebble tundra glacier' },
      { heading: 'Meadow', body: 'violin falcon maple compost planting' },
    ]);
  }
  await storage.foldPending(s.events, s.scores, { burstWindow: storage.DEFAULT_BURST_WINDOW });
  await s.close();
  const text = await createPgTextStore({ pool, brainId, now: () => NOW });
  for (const id of notes.slice(0, 3)) {
    await text.write(id, `# Noise\n\nmaple compost [[id:${notes[7]}]]\n`);
  }
  return snapshotBrain(pool, brainId);
}
