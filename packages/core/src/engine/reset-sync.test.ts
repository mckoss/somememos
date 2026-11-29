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
  const text = createMemoryTextStore({ now });
  const engine = createEngine({
    stores,
    text,
    config: parseBrainConfig({ clientId, roles: ROLES }),
    now,
  });
  return { engine, stores, text, now, tick: () => (t += 60) };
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

  describe('an edit on one copy and a delete on the other, after both reset', () => {
    // Both copies start over with a new, empty server. The delete then goes
    // by name only (no copy has a base any more), and the laptop sends the
    // note as new, so the server takes the text for a note it holds deleted.
    // The phone, which deleted it, deletes that text too when it is the text
    // it removed; a version it never had (the laptop's edit) is kept first as
    // a conflict copy on both, never dropped and never left on one copy only.
    const setUp = async () => {
      const phone = device('phone');
      const laptop = device('laptop');
      for (const x of [phone, laptop]) await x.engine.index();
      await phone.engine.saveNote('memos/basil.md', '# Basil\n\nsow in spring\n');
      const one = new ModelSyncServer({ roles: ROLES, now: phone.now });
      await runSync(phone.engine, (r) => one.handle(r));
      await runSync(laptop.engine, (r) => one.handle(r));
      const two = new ModelSyncServer({ roles: ROLES, now: phone.now });
      for (const x of [phone, laptop]) await x.engine.resetSync();
      return { phone, laptop, two };
    };
    const texts = async (x: ReturnType<typeof device>) =>
      (await x.engine.noteTitles()).map((t) => t.path);
    const settle = async (
      two: ModelSyncServer,
      ...copies: ReturnType<typeof device>[]
    ): Promise<number> => {
      let conflicts = 0;
      for (let i = 0; i < 3; i++) {
        for (const x of copies) {
          conflicts += (await runSync(x.engine, (r) => two.handle(r))).conflicts.length;
        }
      }
      return conflicts;
    };

    it('keeps the edit as a conflict copy, whichever copy syncs first', async () => {
      for (const order of ['phone first', 'laptop first']) {
        const { phone, laptop, two } = await setUp();
        await laptop.engine.saveNote('memos/basil.md', '# Basil\n\nsow in spring, water daily\n');
        await phone.engine.deleteNote('memos/basil.md');
        await settle(two, ...(order === 'phone first' ? [phone, laptop] : [laptop, phone]));
        const paths = await texts(phone);
        expect(paths, order).toHaveLength(1);
        expect(paths[0], order).toMatch(/^memos\/basil\.conflict-phone-/);
        expect(await texts(laptop), order).toEqual(paths);
        for (const x of [phone, laptop]) {
          const copy = await x.engine.readNote(paths[0] as string, { record: false });
          expect(copy.text, order).toBe('# Basil\n\nsow in spring, water daily\n');
        }
        expect(two.texts.size, order).toBe(1);
      }
    });

    it('deletes the text the delete removed, whichever copy sends it again', async () => {
      // The laptop sends the note unchanged: that is the text the phone
      // deleted, so it is deleted everywhere, with no conflict copy.
      for (const order of ['laptop first', 'phone first']) {
        const { phone, laptop, two } = await setUp();
        await phone.engine.deleteNote('memos/basil.md');
        const copies = order === 'laptop first' ? [laptop, phone] : [phone, laptop];
        expect(await settle(two, ...copies), order).toBe(0);
        for (const x of [phone, laptop]) expect(await texts(x), order).toEqual([]);
        expect(two.texts.size, order).toBe(0);
      }
    });

    it('does the same for a delete made before "Compare again" on the same server', async () => {
      for (const edited of [false, true]) {
        const phone = device('phone');
        const laptop = device('laptop');
        for (const x of [phone, laptop]) await x.engine.index();
        await phone.engine.saveNote('memos/basil.md', '# Basil\n\nsow in spring\n');
        const one = new ModelSyncServer({ roles: ROLES, now: phone.now });
        for (const x of [phone, laptop]) await runSync(x.engine, (r) => one.handle(r));
        await phone.engine.deleteNote('memos/basil.md');
        if (edited) {
          await laptop.engine.saveNote('memos/basil.md', '# Basil\n\nsow in spring, water daily\n');
          await runSync(laptop.engine, (r) => one.handle(r));
        }
        await phone.engine.resetSync();
        await settle(one, phone, laptop);
        const paths = await texts(phone);
        expect(await texts(laptop)).toEqual(paths);
        if (edited) {
          expect(paths).toHaveLength(1);
          expect(paths[0]).toMatch(/^memos\/basil\.conflict-phone-/);
        } else {
          expect(paths).toEqual([]);
          expect(one.texts.size).toBe(0);
        }
      }
    });

    it('deletes a note in a merged folder the other copy could not send before the delete arrived', async () => {
      // Both copies made memos/ and memos/basil.md before either synced: the
      // first server merged the folders and named the laptop's note a
      // conflict copy. After both reset, the laptop replays that merge before
      // the folder it merges into, so until the new server settles its names
      // it cannot place (or send) its copy, and the phone's delete of the copy
      // arrives first. The copy's text must not stay behind on the laptop.
      const phone = device('phone');
      const laptop = device('laptop');
      for (const x of [phone, laptop]) await x.engine.index();
      await phone.engine.saveNote('memos/basil.md', '# Basil\n\nfrom the phone\n');
      await laptop.engine.saveNote('memos/basil.md', '# Basil\n\nfrom the laptop\n');
      const one = new ModelSyncServer({ roles: ROLES, now: phone.now });
      for (const x of [phone, laptop, phone]) await runSync(x.engine, (r) => one.handle(r));
      const copy = (await phone.engine.noteTitles()).find((t) => t.path !== 'memos/basil.md');
      expect(copy?.path).toMatch(/^memos\/basil\.conflict-laptop-/);
      const two = new ModelSyncServer({ roles: ROLES, now: phone.now });
      for (const x of [phone, laptop]) await x.engine.resetSync();
      await phone.engine.deleteNote(copy?.id as string);
      await settle(two, phone, laptop);
      for (const x of [phone, laptop]) {
        expect(await texts(x)).toEqual(['memos/basil.md']);
        expect((await x.text.list()).map((e) => e.id)).toEqual([...two.texts.keys()]);
      }
    });

    it('ends in step when the edit names a dangling target the server merges', async () => {
      // The laptop's edit links a name the phone also links from a new note:
      // the server merges the two dangling targets, and the laptop's own
      // version would be respelled to the survivor for a note deleted meanwhile.
      const { phone, laptop, two } = await setUp();
      laptop.tick();
      await laptop.engine.saveNote('memos/basil.md', '# Basil\n\n[[thyme]]\n');
      phone.tick();
      await phone.engine.deleteNote('memos/basil.md');
      await phone.engine.saveNote('memos/sage.md', '# Sage\n\n[[thyme]]\n');
      await settle(two, phone, laptop);
      const stored = async (x: ReturnType<typeof device>) => {
        const out: Record<string, string | undefined> = {};
        for (const e of await x.text.list()) out[e.id] = await x.text.read(e.id);
        return out;
      };
      expect(await stored(phone)).toEqual(await stored(laptop));
      expect(Object.fromEntries([...two.texts].map(([id, t]) => [id, t.text]))).toEqual(
        await stored(phone),
      );
      expect(await texts(phone)).toEqual(await texts(laptop));
      expect((await texts(phone)).some((p) => p.startsWith('memos/basil.conflict-'))).toBe(true);
      for (const x of [phone, laptop])
        expect((await x.engine.prepareSync()).request.ops).toEqual([]);
    });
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
