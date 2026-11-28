// The brain worker's service on permanent ids, in Node, on SQLite
// WebAssembly in memory (the same driver the browser uses): opening and the
// version 1 conversion, folder import, zip export and import, renames and
// other names, and sync on protocol 2 against core's model server. All note
// text is invented.

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { describe, expect, it } from 'vitest';
import { engine, storage } from '@somememos/core';
import type { SqlDriver } from '@somememos/sqlite-store';
import { openBrainService, type BrainService, type DatabaseProvider } from './brain-service.ts';
import { memoryProvider } from './databases.ts';
import { createModelApi, type ModelApi } from './model-api.testing.ts';
import { openOo1Database } from './sqlite-driver.ts';
import type { Timers } from '../sync/schedule.ts';
import type { SyncConflictView, SyncView } from '../sync/types.ts';
import type { UpgradeNotice } from './upgrade.ts';
import { readZip } from './zip.ts';

const sqlite3 = await sqlite3InitModule();

/** Timers that never fire: tests sync with `syncNow` only. */
const stillTimers: Timers = { set: () => 0, clear: () => undefined, now: () => Date.now() };
const ORIGIN = 'https://brain.test';

async function open(
  options: { api?: ModelApi; provider?: DatabaseProvider } = {},
): Promise<BrainService> {
  return openBrainService(options.provider ?? memoryProvider(sqlite3, 'test'), {
    ...(options.api
      ? { origin: ORIGIN, sync: { fetch: options.api.fetch, timers: stillTimers } }
      : {}),
  });
}

const call = <T = unknown>(svc: BrainService, method: string, ...args: unknown[]): Promise<T> =>
  svc.handle('engine', method, args) as Promise<T>;
const host = <T = unknown>(svc: BrainService, method: string, ...args: unknown[]): Promise<T> =>
  svc.handle('host', method, args) as Promise<T>;

async function importFiles(svc: BrainService, files: { path: string; text: string }[]) {
  const id = await host<number>(svc, 'importBegin');
  await host(svc, 'importChunk', id, files);
  return host<{
    imported: number;
    skipped: number;
    renamed: { from: string; to: string; reason: string }[];
  }>(svc, 'importEnd', id);
}

const read = (svc: BrainService, ref: string) =>
  call<engine.NoteView>(svc, 'readNote', ref, { record: false });

const ORCHARD = [
  {
    path: 'memos/Plums.md',
    text: '# Plums\n\nGrafted onto [[pears]], see [[memos/Pears#Rootstock]].\n',
  },
  { path: 'memos/Pears.md', text: '# Pears\n\n## Rootstock\n\nBack to [[Plums|the plums]].\n' },
  {
    path: 'memos/pears.md',
    text: '# Other pears\n\nA second file, the same name in lower case.\n',
  },
  { path: 'memos/orchard/Cider.md', text: '# Cider\n\nMade from [[Pears]] and [[Quinces]].\n' },
];

describe('folder import', () => {
  it('names every file, reads links back to ids, and reports a name clash', async () => {
    const svc = await open();
    const r = await importFiles(svc, ORCHARD);
    expect(r.imported).toBe(4);
    expect(r.renamed).toEqual([
      { from: 'memos/pears.md', to: 'memos/pears (2).md', reason: 'name-taken' },
    ]);
    const plums = await read(svc, 'memos/Plums.md');
    // Links typed in any spelling come back as the note's name.
    expect(plums.text).toBe('# Plums\n\nGrafted onto [[Pears]], see [[Pears#Rootstock]].\n');
    const pears = await read(svc, 'memos/Pears.md');
    expect(pears.backlinks.map((b) => b.path).sort()).toEqual([
      'memos/Plums.md',
      'memos/orchard/Cider.md',
    ]);
    expect(pears.text).toContain('[[Plums|the plums]]');
    // A link to a note that doesn't exist yet is a dangling target, by name.
    const dangling = await call<engine.DanglingView[]>(svc, 'danglingLinks');
    expect(dangling.map((d) => d.name)).toEqual(['Quinces']);
    // The first import of an empty brain is its baseline: no activity.
    const status = await call<engine.EngineStatus>(svc, 'status');
    expect(status.events.edit + status.events.mention).toBe(0);
    svc.close();
  });

  it('an import into a brain with notes is a change with edits, and a file at an existing path updates that note', async () => {
    const svc = await open();
    await importFiles(svc, ORCHARD.slice(0, 2));
    const before = await read(svc, 'memos/Pears.md');
    const r = await importFiles(svc, [
      { path: 'memos/pears.md', text: '# Pears\n\nRewritten.\n' },
      { path: 'memos/Quinces.md', text: '# Quinces\n' },
    ]);
    expect(r.renamed).toEqual([]);
    const after = await read(svc, 'memos/Pears.md');
    expect(after.id).toBe(before.id);
    expect(after.text).toContain('Rewritten.');
    const status = await call<engine.EngineStatus>(svc, 'status');
    expect(status.events.edit).toBeGreaterThan(0);
    const log = await call<engine.ChangeView[]>(svc, 'log', { all: true });
    expect(log[0]?.message).toBe('Imported 2 notes');
    svc.close();
  });
});

describe('renames, folders and other names', () => {
  it('a rename changes no other note, and links show the new name', async () => {
    const svc = await open();
    await importFiles(svc, ORCHARD);
    const plums = await read(svc, 'memos/Plums.md');
    const moved = await call<engine.MoveResult>(
      svc,
      'move',
      'memos/Pears.md',
      'memos/Pear trees.md',
    );
    expect(moved.to).toBe('memos/Pear trees.md');
    const again = await read(svc, 'memos/Plums.md');
    expect(again.hash).toBe(plums.hash);
    expect(again.text).toContain('[[Pear trees]]');
    // The old path finds the note's new one through the name history.
    expect(await host(svc, 'formerPath', 'memos/Pears.md')).toBe('memos/Pear trees.md');
    expect(await host(svc, 'formerPath', 'memos/Nothing.md')).toBeNull();
    svc.close();
  });

  it('a folder rename is one change and rewrites the role patterns that name it', async () => {
    const svc = await open();
    await importFiles(svc, ORCHARD);
    const moved = await call<engine.MoveResult>(svc, 'move', 'memos', 'notes');
    expect(moved.object).toBe('folder');
    expect(moved.rolePatterns).toEqual([{ from: 'memos/', to: 'notes/' }]);
    expect(moved.change.notes).toHaveLength(4);
    const config = await host<storage.BrainConfig>(svc, 'config');
    expect(config.roles.memo).toEqual(['notes/']);
    const cider = await read(svc, 'notes/orchard/Cider.md');
    expect(cider.role).toBe('memo');
    expect(await host(svc, 'formerPath', 'memos/orchard/Cider.md')).toBe('notes/orchard/Cider.md');
    svc.close();
  });

  it('another name opens the note; deleting the note leaves a broken name', async () => {
    const svc = await open();
    await importFiles(svc, ORCHARD);
    const pears = await read(svc, 'memos/Pears.md');
    await call(svc, 'createLink', pears.id, 'memos/orchard/Perry.md');
    const via = await read(svc, 'memos/orchard/Perry.md');
    expect(via.id).toBe(pears.id);
    expect(via.path).toBe('memos/orchard/Perry.md');
    expect(via.notePath).toBe('memos/Pears.md');
    expect((await read(svc, 'memos/Pears.md')).aliases).toEqual(['memos/orchard/Perry.md']);
    await call(svc, 'deleteNote', pears.id);
    const broken = await call<engine.LinkObjectView[]>(svc, 'brokenLinks');
    expect(broken.map((l) => l.path)).toEqual(['memos/orchard/Perry.md']);
    await call(svc, 'deleteLink', 'memos/orchard/Perry.md');
    expect(await call<engine.LinkObjectView[]>(svc, 'brokenLinks')).toEqual([]);
    svc.close();
  });
});

describe('zip export and import', () => {
  it('exports visible text at current paths with a format 2 log, and imports it onto the same ids', async () => {
    const a = await open();
    await importFiles(a, ORCHARD);
    await call(a, 'move', 'memos/Pears.md', 'memos/Pear trees.md');
    const plums = await read(a, 'memos/Plums.md');
    const { archive, notes } = await host<{ archive: Blob; notes: number }>(a, 'exportArchive');
    expect(notes).toBe(4);
    const entries = readZip(new Uint8Array(await archive.arrayBuffer()));
    const text = (name: string) =>
      new TextDecoder().decode(entries.find((e) => e.name === name)?.data);
    expect(text('memos/Plums.md')).toBe(plums.text);
    expect(text('memos/Plums.md')).not.toContain('id:');
    const log = text('events.jsonl');
    expect(JSON.parse(log.slice(0, log.indexOf('\n')))).toMatchObject({
      type: 'format',
      version: 2,
    });

    // Into an empty brain: the log first (it names the ids), then the files.
    const b = await open();
    await call(b, 'importLog', log);
    const r = await importFiles(
      b,
      entries
        .filter((e) => e.name !== 'events.jsonl')
        .map((e) => ({ path: e.name, text: new TextDecoder().decode(e.data) })),
    );
    expect(r.imported).toBe(4);
    const copy = await read(b, 'memos/Plums.md');
    expect(copy.id).toBe(plums.id);
    expect(copy.hash).toBe(plums.hash);
    expect(copy.text).toBe(plums.text);
    a.close();
    b.close();
  });
});

// --- Version 1: a brain kept on the device by the version that keyed notes by path.

const V1_DDL = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE user_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
  item TEXT NOT NULL, time INTEGER NOT NULL, client TEXT NOT NULL, target TEXT);
CREATE TABLE changes (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, time INTEGER NOT NULL,
  client TEXT NOT NULL, message TEXT, op TEXT);
CREATE TABLE change_paths (change_seq INTEGER NOT NULL REFERENCES changes (seq),
  path TEXT NOT NULL, PRIMARY KEY (change_seq, path)) WITHOUT ROWID;
CREATE TABLE content (path TEXT PRIMARY KEY, text TEXT NOT NULL, size INTEGER NOT NULL,
  mtime INTEGER NOT NULL, hash TEXT NOT NULL) WITHOUT ROWID;
INSERT INTO meta (key, value) VALUES ('schema_version', '1');
`;

const V1_NOTES = [
  { path: 'memos/Figs.md', text: '# Figs\n\nNext to the [[walnuts]].\n' },
  { path: 'memos/Walnuts.md', text: '# Walnuts\n\nShade for [[Figs]].\n' },
];

/** A version 1 events database, in memory. */
async function v1Events(
  options: { synced?: boolean; unsent?: boolean; connected?: boolean } = {},
): Promise<SqlDriver> {
  const db = openOo1Database(sqlite3, ':memory:');
  db.exec(V1_DDL);
  const t = 1_790_000_000;
  const bases: Record<string, string> = {};
  for (const n of V1_NOTES) {
    const hash = await storage.contentHash(n.text);
    bases[n.path] = hash;
    db.prepare(
      `INSERT INTO content (path, text, size, mtime, hash) VALUES (:path, :text, :size, :mtime, :hash)`,
    ).run({ path: n.path, text: n.text, size: n.text.length, mtime: t, hash });
    db.prepare(
      `INSERT INTO events (id, kind, item, time, client) VALUES (:id, 'edit', :item, :time, 'old')`,
    ).run({ id: `e-${n.path}`, item: n.path, time: t });
  }
  const meta = (key: string, value: string) =>
    db.prepare(`INSERT INTO user_meta (key, value) VALUES (:key, :value)`).run({ key, value });
  meta('web.config', storage.serializeBrainConfig(storage.defaultBrainConfig('old-device')));
  if (options.synced) {
    meta(
      'sync.state',
      JSON.stringify({ since: 7, pushedEventSeq: 2, pushedChangeSeq: 0, bases, lastSyncAt: t }),
    );
  }
  if (options.connected ?? options.synced) {
    meta(
      'web.sync.connection',
      JSON.stringify({ brainId: 'orchard', token: 'test-token-1234', connectedAt: t }),
    );
    meta('web.sync.brain', JSON.stringify({ brainId: 'orchard', origin: ORIGIN }));
  }
  if (options.unsent) {
    db.prepare(
      `INSERT INTO events (id, kind, item, time, client) VALUES ('e-late', 'read', 'memos/Figs.md', :time, 'old')`,
    ).run({ time: t + 60 });
  }
  return db;
}

/** A provider whose first open is the given events database; later opens are fresh. */
function v1Provider(events: SqlDriver): DatabaseProvider {
  const fresh = memoryProvider(sqlite3, 'test');
  let first: SqlDriver | null = events;
  return {
    storage: fresh.storage,
    open() {
      if (first) {
        const e = first;
        first = null;
        return { events: e, index: openOo1Database(sqlite3, ':memory:') };
      }
      return fresh.open();
    },
    wipe: () => fresh.wipe(),
  };
}

describe('the upgrade from version 1', () => {
  it('converts on open, keeps every note and link, and says what happened', async () => {
    const svc = await open({ provider: v1Provider(await v1Events()) });
    const figs = await read(svc, 'memos/Figs.md');
    expect(figs.text).toBe('# Figs\n\nNext to the [[Walnuts]].\n');
    const walnuts = await read(svc, 'memos/Walnuts.md');
    expect(walnuts.backlinks.map((b) => b.id)).toEqual([figs.id]);
    const notice = await host<UpgradeNotice | null>(svc, 'upgradeNotice');
    expect(notice).toMatchObject({ notes: 2, renamed: [], sync: null });
    expect(await host(svc, 'dismissUpgradeNotice')).toBeNull();
    expect(await host(svc, 'upgradeNotice')).toBeNull();
    svc.close();
  });

  it('a synced copy with nothing waiting starts again from the server', async () => {
    const api = createModelApi();
    // The server's copy, as another (already upgraded) device left it.
    const other = await open({ api });
    await importFiles(other, [{ path: 'memos/Hazel.md', text: '# Hazel\n' }]);
    await host(other, 'syncConnect', { token: api.token, brainId: 'orchard', create: true }, true);
    await host(other, 'syncNow');

    // Opening starts a sync at once, which starts the copy again.
    const svc = await open({ api, provider: v1Provider(await v1Events({ synced: true })) });
    const view = await host<SyncView>(svc, 'syncNow');
    expect(view.problem).toBeNull();
    expect(view.notices.map((n) => n.kind)).toContain('restarted');
    const titles = await call<engine.NoteTitle[]>(svc, 'noteTitles');
    expect(titles.map((t) => t.path)).toEqual(['memos/Hazel.md']);
    expect(view.connected).toBe(true);
    expect(view.upgrade).toBeNull();
    other.close();
    svc.close();
  });

  it('a synced copy with changes the server never got is told to export first', async () => {
    const api = createModelApi();
    api.create('orchard');
    const svc = await open({
      api,
      provider: v1Provider(await v1Events({ synced: true, unsent: true })),
    });
    const view = await host<SyncView>(svc, 'syncNow');
    expect(view.upgrade).toBe('export-first');
    expect(view.problem?.kind).toBe('upgrade');
    expect(view.problem?.message).toMatch(/Export everything first/);
    expect(api.calls.some((c) => c.path.endsWith('/sync'))).toBe(false);
    // Refused without the person's say-so; with it, the copy starts again.
    await expect(host(svc, 'syncRestart', false)).rejects.toThrow(/Export everything first/);
    const after = await host<SyncView>(svc, 'syncRestart', true);
    expect(after.upgrade).toBeNull();
    expect(after.problem).toBeNull();
    expect(await call<engine.NoteTitle[]>(svc, 'noteTitles')).toEqual([]);
    svc.close();
  });
});

// --- Sync on protocol 2, two devices through the model server.

async function twoDevices() {
  const api = createModelApi();
  const a = await open({ api });
  const b = await open({ api });
  await importFiles(
    a,
    ORCHARD.filter((f) => f.path !== 'memos/pears.md'),
  );
  await host(a, 'syncConnect', { token: api.token, brainId: 'orchard', create: true }, true);
  await host(a, 'syncNow');
  await host(b, 'syncConnect', { token: api.token, brainId: 'orchard' }, true);
  await host(b, 'syncNow');
  return { api, a, b };
}

describe('sync, protocol 2', () => {
  it('sends the protocol header, and a rename on one device reaches the other without changing any note', async () => {
    const { api, a, b } = await twoDevices();
    expect(api.calls.filter((c) => c.path.endsWith('/sync')).length).toBeGreaterThan(0);
    const plumsB = await read(b, 'memos/Plums.md');
    await call(a, 'move', 'memos/Pears.md', 'memos/orchard/Pears.md');
    await host(a, 'syncNow');
    const view = await host<SyncView>(b, 'syncNow');
    expect(view.problem).toBeNull();
    const after = await read(b, 'memos/Plums.md');
    expect(after.hash).toBe(plumsB.hash);
    expect(after.text).toContain('[[Pears]]');
    expect((await read(b, 'memos/orchard/Pears.md')).title).toBe('Pears');
    a.close();
    b.close();
  });

  it('an edit made on both devices is kept twice, explained, and resolved by keeping both', async () => {
    const { a, b } = await twoDevices();
    const pa = await read(a, 'memos/Plums.md');
    const pb = await read(b, 'memos/Plums.md');
    await call(a, 'saveNote', pa.id, `${pa.text}\nFrom the first device.\n`, { baseHash: pa.hash });
    await call(b, 'saveNote', pb.id, `${pb.text}\nFrom the second device.\n`, {
      baseHash: pb.hash,
    });
    await host(a, 'syncNow');
    const view = await host<SyncView>(b, 'syncNow');
    expect(view.conflicts).toBe(1);
    const notice = view.notices.find((n) => n.kind === 'conflict');
    expect(notice?.message).toMatch(/changed on another device too/);
    expect(notice?.copyPath).toMatch(/^memos\/Plums\.conflict-/);
    const list = await host<SyncConflictView[]>(b, 'syncConflicts');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ originalId: pa.id, original: 'memos/Plums.md' });
    expect(list[0]?.mine).toContain('From the second device.');
    expect(list[0]?.theirs).toContain('From the first device.');
    const kept = await host<{ kept: string }>(b, 'syncResolve', list[0]?.id, 'both');
    expect(kept.kept).toMatch(/^memos\/Plums \(copy \d{4}-\d{2}-\d{2}\)\.md$/);
    expect(await host<SyncConflictView[]>(b, 'syncConflicts')).toEqual([]);
    const dismissed = await host<SyncView>(b, 'syncDismissNotices');
    expect(dismissed.notices).toEqual([]);
    a.close();
    b.close();
  });

  it('a rename to a name another device took first is refused and explained', async () => {
    const { a, b } = await twoDevices();
    await call(a, 'move', 'memos/Plums.md', 'memos/Stone fruit.md');
    await call(b, 'move', 'memos/orchard/Cider.md', 'memos/Stone fruit.md');
    await host(a, 'syncNow');
    const view = await host<SyncView>(b, 'syncNow');
    const notice = view.notices.find((n) => n.kind === 'rejected');
    expect(notice?.reason).toBe('name-taken');
    expect(notice?.message).toMatch(/another device gave something else that name/);
    expect(notice?.path).toBe('memos/orchard/Cider.md');
    expect((await read(b, 'memos/orchard/Cider.md')).title).toBe('Cider');
    expect((await read(b, 'memos/Stone fruit.md')).title).toBe('Plums');
    a.close();
    b.close();
  });

  it('a server on another protocol stops sync with a plain message', async () => {
    const api = createModelApi();
    const svc = await open({
      api: {
        ...api,
        fetch: (async (input, init) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith('/sync')) {
            return new Response(
              JSON.stringify({ error: { code: 'protocol-mismatch', message: 'old' } }),
              { status: 426, headers: { 'content-type': 'application/json' } },
            );
          }
          return api.fetch(input, init);
        }) as typeof fetch,
      },
    });
    await host(svc, 'syncConnect', { token: api.token, brainId: 'orchard', create: true }, true);
    const view = await host<SyncView>(svc, 'syncNow');
    expect(view.problem?.kind).toBe('version');
    expect(view.autoSync).toBe(false);
    svc.close();
  });
});
