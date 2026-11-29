// `resetSync`: the next sync sends the names again, so a new (or recreated)
// server gets the notes placed, and the same server sees nothing new.
// Invented notes only.

import { describe, expect, it } from 'vitest';
import { createMemoryTextStore } from '../storage/content.js';
import { createMemoryStores } from '../storage/memory.js';
import { parseBrainConfig } from '../storage/index.js';
import { ModelSyncServer } from '../testing/sync-server.js';
import { createEngine } from './engine.js';
import { runSync } from './sync.js';

const ROLES = { memo: ['memos/'] };

function device(clientId: string) {
  let t = 1_800_000_000;
  const now = () => t;
  const stores = createMemoryStores({ now });
  const engine = createEngine({
    stores,
    text: createMemoryTextStore({ now }),
    config: parseBrainConfig({ clientId, roles: ROLES }),
    now,
  });
  return { engine, stores, now, tick: () => (t += 60) };
}

const placed = (s: ModelSyncServer) =>
  s.table
    .entries()
    .filter((e) => e.parent !== null)
    .map((e) => s.table.path(e.id))
    .sort();

describe('resetSync', () => {
  it('sends the names again: a new server gets every note placed', async () => {
    const d = device('phone');
    await d.engine.index();
    await d.engine.saveNote('memos/a.md', '# A\n\nfirst [[later idea]]\n');
    await d.engine.saveNote('memos/deep/b.md', '# B\n\n[[a]]\n');
    await d.engine.createLink('memos/a.md', 'memos/alias.md');
    const one = new ModelSyncServer({ roles: ROLES, now: d.now });
    await runSync(d.engine, (r) => one.handle(r));
    expect(one.table.lookup('memos/a.md')).toBeDefined();

    await d.engine.resetSync();
    const two = new ModelSyncServer({ roles: ROLES, now: d.now });
    const prepared = await d.engine.prepareSync();
    expect(prepared.request.ops.filter((o) => o.op === 'name').length).toBeGreaterThan(0);
    await runSync(d.engine, (r) => two.handle(r));
    expect(two.texts.size).toBe(2);
    expect(placed(two)).toEqual(placed(one));
    expect(two.table.lookup('memos/a.md')).toBe(one.table.lookup('memos/a.md'));
    // The dangling target the text links is there too.
    expect(two.table.unplacedNotes().map((e) => e.name)).toEqual(['later idea']);
    expect((await d.engine.prepareSync()).request.ops).toEqual([]);

    // Later changes sort after everything held before the reset.
    d.tick();
    await d.engine.move('memos/a.md', 'memos/renamed.md');
    await runSync(d.engine, (r) => two.handle(r));
    expect(two.table.lookup('memos/renamed.md')).toBeDefined();
    expect((await d.engine.readNote('memos/renamed.md', { record: false })).path).toBe(
      'memos/renamed.md',
    );
  });

  it('adds nothing when the server is the same brain as before', async () => {
    const d = device('phone');
    await d.engine.index();
    await d.engine.saveNote('memos/a.md', '# A\n\n[[b]]\n');
    await d.engine.saveNote('memos/p/b.md', '# B\n');
    const one = new ModelSyncServer({ roles: ROLES, now: d.now });
    await runSync(d.engine, (r) => one.handle(r));
    const entries = one.entries.length;
    const mutation = one.mutation;
    await d.engine.resetSync();
    const r = await runSync(d.engine, (q) => one.handle(q));
    expect(r.conflicts).toEqual([]);
    expect(one.entries.length).toBe(entries);
    expect(one.mutation).toBe(mutation);
    expect((await d.engine.prepareSync()).request.ops).toEqual([]);
    expect((await d.engine.noteTitles()).map((t) => t.path)).toEqual([
      'memos/a.md',
      'memos/p/b.md',
    ]);
  });

  it('meets another brain on a server by the usual rules', async () => {
    const a = device('phone');
    const b = device('laptop');
    for (const x of [a, b]) await x.engine.index();
    await a.engine.saveNote('memos/p/one.md', '# One from a\n');
    await b.engine.saveNote('memos/p/two.md', '# Two from b\n');
    const one = new ModelSyncServer({ roles: ROLES, now: a.now });
    const other = new ModelSyncServer({ roles: ROLES, now: a.now });
    await runSync(a.engine, (r) => one.handle(r));
    await runSync(b.engine, (r) => other.handle(r));
    // `a` moves to the server `b` uses.
    await a.engine.resetSync();
    for (let i = 0; i < 2; i++) {
      await runSync(a.engine, (r) => other.handle(r));
      await runSync(b.engine, (r) => other.handle(r));
    }
    const paths = async (x: ReturnType<typeof device>) =>
      (await x.engine.noteTitles()).map((t) => t.path);
    expect(await paths(a)).toEqual(['memos/p/one.md', 'memos/p/two.md']);
    expect(await paths(b)).toEqual(await paths(a));
    for (const x of [a, b]) expect((await x.engine.prepareSync()).request.ops).toEqual([]);
  });

  it('sends a merge another server made as the create it stood for', async () => {
    // Two devices make the same folder (and the same dangling target) before
    // either syncs: the first server merges them. Then one device moves to a
    // new server. Only a server merges, so the merges go as creates, and the
    // new server merges them again by its own rules.
    const a = device('phone');
    const b = device('laptop');
    for (const x of [a, b]) await x.engine.index();
    await a.engine.saveNote('memos/shared/one.md', '# One\n\n[[some idea]]\n');
    await b.engine.saveNote('memos/shared/two.md', '# Two\n\n[[some idea]]\n');
    const one = new ModelSyncServer({ roles: ROLES, now: a.now });
    await runSync(a.engine, (r) => one.handle(r));
    await runSync(b.engine, (r) => one.handle(r));
    await runSync(a.engine, (r) => one.handle(r));
    const merges = (await b.stores.events.names()).filter((e) => e.record.op === 'merge');
    expect(merges.length).toBeGreaterThan(0);

    await b.engine.resetSync();
    const two = new ModelSyncServer({ roles: ROLES, now: b.now });
    const prepared = await b.engine.prepareSync();
    expect(prepared.request.ops.some((o) => o.op === 'name' && o.record.op === 'merge')).toBe(
      false,
    );
    const r = await runSync(b.engine, (q) => two.handle(q));
    expect(r.conflicts).toEqual([]);
    expect(placed(two)).toEqual(placed(one));
    expect(two.table.unplacedNotes().map((e) => e.name)).toEqual(['some idea']);
    expect((await b.engine.syncStatus()).pending.names).toBe(0);
    expect((await b.engine.noteTitles()).map((t) => t.path)).toEqual([
      'memos/shared/one.md',
      'memos/shared/two.md',
    ]);
  });
});
