// The engine conformance suite, version 2 (permanent ids and names; PLAN.md
// section 4, "Identity"). Every host of the engine runs it with its own stores
// and text: memory (core, with a text store and with a working folder),
// SQLite with the node:sqlite driver (@somememos/sqlite-store), SQLite in a
// real browser (the web app), Postgres (the server).
//
//   import { describeEngineConformance } from '@somememos/core/testing/engine';
//   describeEngineConformance('sqlite', ({ now, analyzer }) => ({ stores, text, dispose }));
//
// `text` is a `NoteTextStore` (stored form by id) or a `WorkingFolder`
// (visible files); a host whose text is a working folder also passes its
// `files`, and the working-folder tests run too.
//
// Test-only (imports vitest and fast-check): excluded from core's built
// `dist` and exported only under the `source` condition. All note text is
// invented; the replay uses the synthetic brain generator.

import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import * as markdown from '../markdown/index.js';
import { idGenerator, seededRandom } from '../names/ids.js';
import type { NameEntry } from '../names/table.js';
import { parseBrainConfig, type BrainConfig } from '../storage/config.js';
import { expectScoresClose } from '../storage/conformance.testing.js';
import {
  contentHash,
  type FileStore,
  type NoteTextStore,
  type WorkingFolder,
} from '../storage/content.js';
import { refreshNames } from '../storage/names.js';
import type { Awaitable, NoteId, Stores, StoresOptions } from '../storage/types.js';
import { readPendingRemote } from '../indexing/state.js';
import { SYNC_LIMITS, truncateChangeMessage, type SyncResponse } from '../sync/protocol.js';
import { combineAll, eventScore } from '../timescore/timescore.js';
import { filesAfter, generateBrain, roleOf } from '../testing/brain.js';
import { ModelSyncServer } from '../testing/sync-server.js';
import { createEngine, localDate } from './engine.js';
import { applyConfigChange, reconcileConfig } from './reconfigure.js';
import { runSync, toSyncChange, toSyncEvent } from './sync.js';
import { EngineError, type Engine, type SyncConflict, type TreeFolder } from './types.js';

/** What a host provides for one test: fresh, empty stores and text. */
export interface EngineHost {
  readonly stores: Stores;
  /** Where note text lives: a text store (stored form by id) or a working folder. */
  readonly text: NoteTextStore | WorkingFolder;
  /** For a working folder: the plain files under it, so the working-folder tests run. */
  readonly files?: FileStore;
  /** Releases what the factory made (the suite closes `stores` first). */
  dispose?(): Awaitable<void>;
}

/** Opens fresh stores (with `options`, which carries the clock) and empty text. */
export type EngineHostFactory = (
  options: StoresOptions & { readonly now: () => number },
) => Awaitable<EngineHost>;

export interface EngineConformanceOptions {
  /** Per-test timeout in ms. Default 60000. */
  readonly timeout?: number;
  /** Synthetic brain seeds to replay. Default [1, 7]. */
  readonly seeds?: readonly number[];
  /** Runs of each property test. Default 12. */
  readonly runs?: number;
}

const ROLES: markdown.FolderRolesConfig = {
  memo: ['memos/'],
  dated: ['diary/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md'],
  source: ['sources/'],
  excluded: ['private/'],
};

const T = 1_800_000_000;

function configWith(
  roles: markdown.FolderRolesConfig = ROLES,
  clientId = 'conformance-client',
): BrainConfig {
  return parseBrainConfig({ clientId, roles });
}

/** Survives JSON unchanged: what crosses a worker boundary. */
function expectJsonSafe(value: unknown): void {
  expect(JSON.parse(JSON.stringify(value))).toStrictEqual(value);
}

type Entry = { kind: string; item: string; time: number };

const sortEntries = (list: Entry[]): Entry[] =>
  [...list].sort((a, b) =>
    `${a.kind}\0${a.item}\0${a.time}` < `${b.kind}\0${b.item}\0${b.time}` ? -1 : 1,
  );

let seedCounter = 1;

/**
 * Registers the engine conformance tests. `factory` is called for every test
 * (sometimes twice or three times, for replicas) and must return empty stores
 * and empty text.
 */
export function describeEngineConformance(
  name: string,
  factory: EngineHostFactory,
  options: EngineConformanceOptions = {},
): void {
  const env =
    (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
  // `SOMEMEMOS_TEST_TIMEOUT=600000` raises the per-test timeout (ms), for high run counts.
  const envTimeout = Number(env.SOMEMEMOS_TEST_TIMEOUT ?? Number.NaN);
  const timeout =
    Number.isSafeInteger(envTimeout) && envTimeout > 0 ? envTimeout : (options.timeout ?? 60_000);
  const seeds = options.seeds ?? [1, 7];
  // `SOMEMEMOS_SYNC_RUNS=500` runs the generated properties at a higher count.
  const envRuns = Number(env.SOMEMEMOS_SYNC_RUNS ?? Number.NaN);
  const runs = Number.isSafeInteger(envRuns) && envRuns > 0 ? envRuns : (options.runs ?? 12);
  // `SOMEMEMOS_SYNC_SEED=<seed> SOMEMEMOS_SYNC_PATH=<path>` replays a counterexample
  // fast-check reported (narrow it with `-t` to the property that found it).
  const envSeed = Number(env.SOMEMEMOS_SYNC_SEED ?? Number.NaN);
  const replay = {
    numRuns: runs,
    ...(Number.isSafeInteger(envSeed) ? { seed: envSeed } : {}),
    ...(env.SOMEMEMOS_SYNC_PATH ? { path: env.SOMEMEMOS_SYNC_PATH } : {}),
  };

  describe(`engine conformance: ${name}`, () => {
    const hosts: EngineHost[] = [];
    afterEach(async () => {
      for (const host of hosts.splice(0)) {
        await host.stores.close();
        await host.dispose?.();
      }
      // A property at a high run count leaves thousands of hosts to close.
    }, timeout);

    /** A fresh brain: host, engine, and a settable clock. */
    const brain = async (
      config = configWith(),
      options: { readonly maxSyncNoteBytes?: number } = {},
    ) => {
      let now = T;
      const clock = () => now;
      const host = await factory({ now: clock, analyzer: config.analyzer });
      hosts.push(host);
      const newId = idGenerator(seededRandom(seedCounter++ * 7919));
      const engine = createEngine({
        stores: host.stores,
        text: host.text,
        config,
        now: clock,
        newId,
        ...options,
      });
      return {
        ...host,
        engine,
        config,
        clock,
        newId,
        setNow(t: number) {
          now = t;
        },
        tick(seconds = 60) {
          now += seconds;
          return now;
        },
        /** Every event, without seq and id (name entries left out). */
        async entries(): Promise<Entry[]> {
          return (await host.stores.events.readAfter(0))
            .filter((e) => e.kind !== 'name')
            .map((e) => ({ kind: e.kind, item: (e as { item: string }).item, time: e.time }));
        },
        /** The id of the note at a path now (throws when there is none). */
        async id(path: string): Promise<NoteId> {
          const view = await engine.readNote(path, { record: false });
          return view.id;
        },
        /** The id a link to `name` from `from` stores (its first link). */
        async linkId(from: string): Promise<NoteId> {
          const view = await engine.readNote(from, { record: false });
          return view.links[0]?.id as NoteId;
        },
      };
    };
    type Brain = Awaited<ReturnType<typeof brain>>;

    const code = async (promise: Promise<unknown>): Promise<string> => {
      try {
        await promise;
      } catch (error) {
        expect(error).toBeInstanceOf(EngineError);
        expectJsonSafe((error as EngineError).toJSON());
        return (error as EngineError).code;
      }
      throw new Error('expected an EngineError');
    };

    /** Each note's stored hash and outgoing link targets, by id. */
    const storedState = async (b: Brain) => {
      const out: Record<string, { hash: string; links: string[] }> = {};
      for (const n of await b.stores.notes.listNotes()) {
        out[n.id] = {
          hash: n.contentHash,
          links: (await b.stores.notes.linksFrom(n.id)).map((l) => l.target),
        };
      }
      return out;
    };

    it('takes a baseline that logs nothing, then has nothing to do', { timeout }, async () => {
      const b = await brain();
      const first = await b.engine.index();
      expectJsonSafe(first);
      expect(first).toMatchObject({ baseline: true, scanned: 0, changed: [] });
      expect(first.events).toEqual({ edit: 0, mention: 0 });
      const second = await b.engine.index();
      expect(second).toMatchObject({ baseline: false, indexed: 0, removed: 0 });
      expect(await b.entries()).toEqual([]);
      expect((await b.engine.status()).firstIndexedAt).toBe(T);
    });

    it('saves a new note: an edit, its mentions, and a change record', { timeout }, async () => {
      const b = await brain();
      await b.engine.index();
      b.tick();
      const text = '# Lantern\n\nLit by [[wick]] and [[memos/oil]].\r\n\nUnicode: café ✓\n';
      const saved = await b.engine.saveNote('memos/lantern.md', text, {
        message: 'ingest lantern notes',
      });
      expectJsonSafe(saved);
      expect(saved.status).toBe('saved');
      if (saved.status !== 'saved') return;
      expect(saved).toMatchObject({ created: true, path: 'memos/lantern.md' });
      expect(saved.change).toMatchObject({
        message: 'ingest lantern notes',
        op: 'ingest',
        notes: [saved.id],
        client: 'conformance-client',
        time: T + 60,
        conflictOf: null,
      });
      const note = await b.engine.readNote('memos/lantern.md', { record: false });
      expectJsonSafe(note);
      // The visible text comes back exactly; the stored form links by id.
      expect(note.text).toBe(text);
      expect(note.hash).toBe(saved.hash);
      expect(note.namesRevision).toBe(saved.namesRevision);
      expect(note).toMatchObject({
        id: saved.id,
        title: 'Lantern',
        role: 'memo',
        date: null,
        recorded: false,
      });
      // Dangling links come last, by id.
      const byName = [...note.links].sort((x, y) => (x.name < y.name ? -1 : 1));
      expect(byName.map((l) => [l.name, l.path, l.dangling])).toEqual([
        ['memos/oil', null, true],
        ['wick', null, true],
      ]);
      const [oil, wick] = byName.map((l) => l.id);
      expect(sortEntries(await b.entries())).toEqual(
        sortEntries([
          { kind: 'edit', item: saved.id, time: T + 60 },
          { kind: 'mention', item: wick as string, time: T + 60 },
          { kind: 'mention', item: oil as string, time: T + 60 },
        ]),
      );
      expect((await b.engine.status()).uncommitted).toEqual([]);
      expect(note.sections.length).toBeGreaterThan(0);
      expect((await b.engine.danglingLinks()).map((d) => [d.name, d.count]).sort()).toEqual([
        ['memos/oil', 1],
        ['wick', 1],
      ]);
      const stored = await b.text.read(saved.id);
      expect(stored).toContain(`[[id:${wick}]]`);
      expect(await b.engine.render(stored as string)).toBe(text);
    });

    it(
      'logs a read for a memo only, and refuses excluded and missing paths',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        await b.engine.saveNote('memos/a.md', '# A\n');
        await b.engine.saveNote('sources/s.md', '# S\n');
        const read = await b.engine.readNote('memos/a.md');
        expect(read.recorded).toBe(true);
        expect((await b.engine.readNote('sources/s.md')).recorded).toBe(false);
        expect((await b.engine.readNote(read.id, { record: false })).path).toBe('memos/a.md');
        expect((await b.engine.status()).events.read).toBe(1);
        expect(await code(b.engine.readNote('private/secret.md'))).toBe('excluded');
        expect(await code(b.engine.readNote('memos/none.md'))).toBe('not-found');
        expect(await code(b.engine.readNote('../outside.md'))).toBe('invalid-path');
        expect(await code(b.engine.readNote('memos/a.txt'))).toBe('invalid-path');
        expect(await code(b.engine.readNote('n_0000000000000000'))).toBe('not-found');
        const hot = await b.engine.list('hot');
        expect(hot.results.map((r) => [r.item, r.path])).toEqual([[read.id, 'memos/a.md']]);
      },
    );

    it(
      'scores blog posts like memos, dates them from the path, and reads their publish state',
      { timeout },
      async () => {
        const b = await brain(configWith({ ...ROLES, blog: markdown.DEFAULT_FOLDER_ROLES.blog }));
        await b.engine.index();
        await b.engine.saveNote('memos/loom.md', '# Loom\n');
        b.tick();
        const draft = '# Weaving notes\n\nWarp and weft on the [[loom]].\n';
        const live = '---\ntitle: Dye pots\npublished: true\n---\n\nIndigo dye pots.\n';
        const post = await b.engine.saveNote('blog/2027/2027-03-04-weaving.md', draft);
        const about = await b.engine.saveNote('blog/about.md', live);
        const loom = await b.id('memos/loom.md');
        const entries = await b.entries();
        expect(entries).toContainEqual({ kind: 'edit', item: post.id, time: T + 60 });
        expect(entries).toContainEqual({ kind: 'edit', item: about.id, time: T + 60 });
        expect(entries).toContainEqual({ kind: 'mention', item: loom, time: T + 60 });
        const dated = await b.engine.readNote('blog/2027/2027-03-04-weaving.md');
        expect(dated).toMatchObject({
          role: 'blog',
          date: '2027-03-04',
          published: false,
          recorded: true,
        });
        const undated = await b.engine.readNote('blog/about.md', { record: false });
        expect(undated).toMatchObject({ role: 'blog', date: null, published: true });
        expect((await b.engine.status()).notes).toMatchObject({ total: 3, memo: 1, blog: 2 });
        const hot = await b.engine.list('hot');
        expect(hot.results.find((r) => r.item === about.id)).toMatchObject({
          role: 'blog',
          published: true,
          date: null,
          path: 'blog/about.md',
        });
        const inMarch = await b.engine.search('weft', { since: '2027-03-01' });
        expect(inMarch.results.map((r) => r.path)).toEqual(['blog/2027/2027-03-04-weaving.md']);
        const titles = await b.engine.noteTitles();
        expect(titles.find((t) => t.path === 'blog/about.md')).toEqual({
          id: about.id,
          path: 'blog/about.md',
          title: 'Dye pots',
          role: 'blog',
          date: null,
          published: true,
        });
      },
    );

    it(
      'refuses a stale base hash with the current version, and skips an unchanged save',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        const first = await b.engine.saveNote('memos/plan.md', '# Plan\n\nv1\n', {
          baseHash: null,
        });
        expect(first.status).toBe('saved');
        const base = first.status === 'saved' ? first.hash : '';
        b.tick();
        const second = await b.engine.saveNote('memos/plan.md', '# Plan\n\nv2\n', {
          baseHash: base,
        });
        expect(second.status).toBe('saved');
        const stale = await b.engine.saveNote('memos/plan.md', '# Plan\n\nv3\n', {
          baseHash: base,
        });
        expectJsonSafe(stale);
        expect(stale).toMatchObject({
          status: 'conflict',
          id: first.id,
          baseHash: base,
          currentText: '# Plan\n\nv2\n',
        });
        expect((await b.engine.saveNote('memos/plan.md', 'x', { baseHash: null })).status).toBe(
          'conflict',
        );
        expect(
          (await b.engine.saveNote('memos/new.md', 'x', { baseHash: 'f'.repeat(64) })).status,
        ).toBe('conflict');
        expect((await b.engine.readNote('memos/plan.md', { record: false })).text).toBe(
          '# Plan\n\nv2\n',
        );
        const changes = (await b.engine.log()).length;
        expect((await b.engine.saveNote('memos/plan.md', '# Plan\n\nv2\n')).status).toBe(
          'unchanged',
        );
        expect((await b.engine.log()).length).toBe(changes);
        expect((await b.engine.status()).events.edit).toBe(2);
        // A note that does not exist was not created by the refused saves.
        expect(await code(b.engine.readNote('memos/new.md'))).toBe('not-found');
      },
    );

    it('refuses excluded paths and changes to an existing source', { timeout }, async () => {
      const b = await brain();
      await b.engine.index();
      expect(await code(b.engine.saveNote('private/diary.md', 'secret'))).toBe('excluded');
      const created = await b.engine.saveNote('sources/paper.md', '# Paper\n\nOn [[kilns]].\n');
      expect(created.status).toBe('saved');
      expect(await code(b.engine.saveNote('sources/paper.md', '# Paper\n\nEdited.\n'))).toBe(
        'source-immutable',
      );
      // A source logs no edit and mentions nothing.
      expect(await b.entries()).toEqual([]);
      expect(JSON.stringify(await b.engine.names())).not.toContain('diary');
    });

    it('gives a dangling target’s id to the note created for it', { timeout }, async () => {
      const b = await brain();
      await b.engine.index();
      await b.engine.saveNote('memos/garden.md', '# Garden\n\nTry [[Compost Tea]].\n');
      const target = await b.linkId('memos/garden.md');
      b.tick();
      const tea = await b.engine.saveNote('memos/compost tea.md', '# Compost tea\n');
      expect(tea).toMatchObject({ status: 'saved', id: target, created: true });
      const titles = await b.engine.noteTitles();
      expect(titles.map((t) => t.path)).toEqual(['memos/compost tea.md', 'memos/garden.md']);
      expect(await b.engine.danglingLinks()).toEqual([]);
      const view = await b.engine.readNote('memos/compost tea.md', { record: false });
      expect(view.backlinks.map((l) => l.path)).toEqual(['memos/garden.md']);
      const garden = await b.engine.readNote('memos/garden.md', { record: false });
      expect(garden.links).toEqual([
        { id: target, path: 'memos/compost tea.md', name: 'compost tea', dangling: false },
      ]);
      // The link was resolved once, at save: its visible text is now the note's name.
      expect(garden.text).toBe('# Garden\n\nTry [[compost tea]].\n');
      // The mention counts for the note: one history, one id.
      const hot = await b.engine.list('hot');
      expect(hot.results.filter((r) => r.item === target)).toHaveLength(1);
      expect(hot.results.find((r) => r.item === target)?.dangling).toBe(false);
    });

    it(
      'renames and moves a note by name records only: no edit, no new hash, links follow',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        const old = await b.engine.saveNote('memos/old.md', '# Old\n');
        await b.engine.saveNote('memos/linker.md', '# Linker\n\n[[old]] and [[memos/new]].\n');
        b.tick();
        const before = await storedState(b);
        const scores = await b.stores.scores.getAll();
        const events = await b.stores.events.lastSeq();
        const moved = await b.engine.move('memos/old.md', 'memos/sub/renamed.md', {
          message: 'update rename',
        });
        expectJsonSafe(moved);
        expect(moved).toMatchObject({
          status: 'moved',
          id: old.id,
          object: 'note',
          from: 'memos/old.md',
          to: 'memos/sub/renamed.md',
          rolePatterns: [],
        });
        expect(moved.change.notes).toEqual([old.id]);
        expect(moved.index.events).toEqual({ edit: 0, mention: 0 });
        // No new version of any text, no event, no score moved.
        expect(await storedState(b)).toEqual(before);
        expectScoresClose(await b.stores.scores.getAll(), scores);
        expect((await b.stores.events.readAfter(events)).filter((e) => e.kind !== 'name')).toEqual(
          [],
        );
        const linker = await b.engine.readNote('memos/linker.md', { record: false });
        expect(linker.text).toBe('# Linker\n\n[[renamed]] and [[memos/new]].\n');
        expect(
          (await b.engine.readNote(old.id as string, { record: false })).backlinks.map(
            (l) => l.path,
          ),
        ).toEqual(['memos/linker.md']);
        expect(
          (await b.engine.search('Linker', { mode: 'all' })).results[0]?.snippet?.text ?? '',
        ).not.toContain('[[old]]');
        expect(await code(b.engine.move('memos/gone.md', 'memos/x.md'))).toBe('not-found');
        expect(await code(b.engine.move('memos/sub/renamed.md', 'memos/linker.md'))).toBe('exists');
        expect(await code(b.engine.move('memos/sub/renamed.md', 'private/x.md'))).toBe('excluded');
        expect(await code(b.engine.move('memos/sub', 'memos/sub/inner'))).toBe('cycle');

        const deleted = await b.engine.deleteNote('memos/sub/renamed.md', { message: 'lint drop' });
        expect(deleted).toMatchObject({ id: old.id, path: 'memos/sub/renamed.md' });
        expect(deleted.change).toMatchObject({ op: 'lint', notes: [old.id] });
        expect(await code(b.engine.readNote('memos/sub/renamed.md'))).toBe('not-found');
        expect(await code(b.engine.deleteNote('memos/sub/renamed.md'))).toBe('not-found');
        const after = await b.engine.readNote('memos/linker.md', { record: false });
        // The deleted note keeps its id and name; links to it dangle.
        expect(after.links.map((l) => [l.id === old.id, l.name, l.dangling])).toContainEqual([
          true,
          'renamed',
          true,
        ]);
        expect(after.text).toBe('# Linker\n\n[[renamed]] and [[memos/new]].\n');
        expect((await b.engine.danglingLinks()).map((d) => d.id)).toContain(old.id);
        // Its scores stay with its id; it is listed as a dangling target.
        const hot = await b.engine.list('hot');
        expect(hot.results.find((r) => r.item === old.id)).toMatchObject({
          dangling: true,
          path: null,
        });
        // An empty folder can be deleted; a folder with notes cannot.
        expect(await code(b.engine.deleteFolder('memos'))).toBe('not-empty');
        expect(await b.engine.deleteFolder('memos/sub')).toMatchObject({ path: 'memos/sub' });
        expect((await b.engine.folders()).map((f) => f.path)).toEqual(['memos']);
      },
    );

    it(
      'moves a folder: every note in it, role patterns that name it, nothing re-versioned',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        await b.engine.saveNote('memos/garden/tea.md', '# Tea\n\nSee [[soil]].\n');
        await b.engine.saveNote('memos/garden/soil.md', '# Soil\n');
        await b.engine.saveNote('memos/index.md', '# Index\n\n[[memos/garden/tea]] [[soil]]\n');
        const before = await storedState(b);
        const moved = await b.engine.move('memos/garden', 'memos/yard');
        expect(moved).toMatchObject({ object: 'folder', from: 'memos/garden', to: 'memos/yard' });
        expect(moved.change.notes).toHaveLength(2);
        expect(await storedState(b)).toEqual(before);
        expect((await b.engine.readNote('memos/index.md', { record: false })).text).toBe(
          '# Index\n\n[[tea]] [[soil]]\n',
        );
        expect((await b.engine.folders()).map((f) => [f.path, f.notes])).toEqual([
          ['memos', 1],
          ['memos/yard', 2],
        ]);
        // A folder a role names: the pattern follows it in the same change.
        const top = await b.engine.move('memos', 'notes');
        expect(top.rolePatterns).toEqual([{ from: 'memos/', to: 'notes/' }]);
        expect(b.engine.config.roles.memo).toEqual(['notes/']);
        expect((await b.engine.readNote('notes/yard/tea.md', { record: false })).role).toBe('memo');
        expect((await b.engine.status()).notes.memo).toBe(3);
        expect(await storedState(b)).toEqual(before);
      },
    );

    it(
      'keeps attachment links as typed, but not notes with dots in their names',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        const node = await b.engine.saveNote('memos/node.js.md', '# Node\n');
        const text =
          '# Album\n\n![[photo.png]] [[scan.PDF|the scan]] [[v1.2]] [[node.js]] ![[drawing.excalidraw]]\n';
        await b.engine.saveNote('memos/album.md', text);
        const album = await b.engine.readNote('memos/album.md', { record: false });
        expect(album.text).toBe(text);
        expect(album.links.map((l) => [l.name, l.dangling])).toEqual([
          ['node.js', false],
          ['v1.2', true],
        ]);
        expect((await b.engine.danglingLinks()).map((d) => d.name)).toEqual(['v1.2']);
        const stored = (await b.text.read(album.id)) as string;
        expect(stored).toContain('![[photo.png]]');
        expect(stored).toContain(`[[id:${node.id}]]`);
        const mentions = (await b.entries()).filter((e) => e.kind === 'mention');
        expect(mentions.map((e) => e.item)).toContain(node.id);
        expect(mentions).toHaveLength(2);
      },
    );

    it(
      'leaves no trace of excluded notes, and makes no object for a link into them',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        await b.engine.saveNote('memos/hidden/plans.md', '# Surprise party\n\nconfetti\n');
        const hidden = configWith({ ...ROLES, excluded: ['private/', 'memos/hidden/'] });
        await applyConfigChange({
          stores: b.stores,
          text: b.text,
          from: b.config,
          to: hidden,
          now: b.clock,
        });
        const e = createEngine({
          stores: b.stores,
          text: b.text,
          config: hidden,
          now: b.clock,
          newId: b.newId,
        });
        const typed =
          '# Week\n\n[[plans]] [[memos/hidden/plans]] [[memos/hidden/other]] confetti\n';
        await e.saveNote('memos/week.md', typed);
        const week = await e.readNote('memos/week.md', { record: false });
        // A link to the excluded note it already knew keeps the note's id; one
        // to nothing known in excluded territory stays as typed (no object is made).
        expect(week.text).toBe('# Week\n\n[[plans]] [[plans]] [[memos/hidden/other]] confetti\n');
        expect(await e.danglingLinks()).toEqual([]);
        expect(week.links).toEqual([]);

        const results = await e.search('confetti surprise party', { mode: 'all' });
        expect(results.results.map((r) => r.path)).toEqual(['memos/week.md']);
        const all = JSON.stringify([
          await e.status(),
          results,
          await e.danglingLinks(),
          await e.noteTitles(),
          await e.log({ all: true }),
          await e.exportLog(),
          await e.list('hot'),
          await e.names(),
          await e.prepareSync(),
        ]);
        expect(all).not.toContain('plans.md');
        expect(all).not.toContain('Surprise');
        expect(await code(e.readNote('memos/hidden/plans.md'))).toBe('excluded');
      },
    );

    it(
      'searches every indexed role and lists memos and dangling items, with JSON-safe results',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        await b.engine.saveNote('memos/glaze.md', '# Glaze\n\nCeladon glaze on the [[kiln]].\n');
        await b.engine.saveNote('diary/2027/01/2027-01-05.md', '# 2027-01-05\n\nMixed glaze.\n');
        await b.engine.saveNote('diary/2027/02/2027-02-10.md', '# 2027-02-10\n\nFired glaze.\n');
        await b.engine.saveNote('sources/glaze-book.md', '# Glaze book\n\nAbout glaze.\n');
        b.tick(86_400 * 30);
        await b.engine.saveNote(
          'memos/glaze.md',
          '# Glaze\n\nCeladon glaze on the [[kiln]], with [[clay]].\n',
        );
        const all = await b.engine.search('glaze', { mode: 'all' });
        expectJsonSafe(all);
        expect(new Set(all.results.map((r) => r.role))).toEqual(
          new Set(['memo', 'dated', 'source']),
        );
        for (const r of all.results) {
          expect(r.snippet?.text ?? '').toMatch(/glaze/i);
          expect(r.sectionId).toMatch(/^n_[0-9a-z]{16}#\d+$/);
        }
        const hot = await b.engine.search('glaze', { mode: 'hot', limit: 2 });
        expect(hot.results).toHaveLength(2);
        expect(hot.results[0]?.path).toBe('memos/glaze.md');
        const january = await b.engine.search('glaze', {
          since: '2027-01-01',
          until: '2027-01-31',
        });
        expect(january.results.map((r) => r.path)).toEqual(['diary/2027/01/2027-01-05.md']);
        expect(await code(b.engine.search('glaze', { since: 'last week' }))).toBe(
          'invalid-argument',
        );
        expect(await code(b.engine.search('glaze', { mode: 'warm' as never }))).toBe(
          'invalid-argument',
        );
        for (const mode of ['hot', 'trending', 'neglected', 'all'] as const) {
          const list = await b.engine.list(mode);
          expectJsonSafe(list);
          for (const r of list.results) expect(r.role === 'memo' || r.dangling).toBe(true);
        }
        const clay = (await b.engine.readNote('memos/glaze.md', { record: false })).links.find(
          (l) => l.name === 'clay',
        );
        const hotList = await b.engine.list('hot');
        expect(hotList.results.find((r) => r.item === clay?.id)).toMatchObject({
          dangling: true,
          path: null,
          title: 'clay',
        });
        expect((await b.engine.search('  ')).query).toBeNull();
        const before = (await b.engine.status()).events;
        await b.engine.search('glaze');
        expect((await b.engine.status()).events).toEqual(before);
      },
    );

    it(
      'commits changes made outside the engine, with paths and messages',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        const a = await b.engine.saveNote('memos/a.md', '# A\n');
        const c = await b.engine.saveNote('memos/b/c.md', '# C\n');
        b.tick();
        // Another program changes the text behind the engine's back.
        await b.text.write(a.id as string, '# A\n\nmore\n', { mtime: T + 30 });
        await b.text.write(c.id as string, '# C\n\nmore\n', { mtime: T + 30 });
        const partial = await b.engine.commit({ message: 'update a only', paths: ['memos/a.md'] });
        expectJsonSafe(partial);
        expect(partial).toMatchObject({
          committed: true,
          remaining: [{ id: c.id, path: 'memos/b/c.md' }],
        });
        expect(partial.change?.notes).toEqual([a.id]);
        expect(partial.index.events.edit).toBe(2);
        const folder = await b.engine.commit({ paths: ['memos/b/'] });
        expect(folder.change).toMatchObject({ message: null, op: null, notes: [c.id] });
        const none = await b.engine.commit({ message: 'nothing' });
        expect(none).toMatchObject({ committed: false, change: null, remaining: [] });
        expect((await b.engine.status()).uncommitted).toEqual([]);
      },
    );

    it(
      'shows the change log newest first, hiding dated-only changes unless asked',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        b.setNow(T + 100);
        const a = await b.engine.saveNote('memos/a.md', '# A\n', { message: 'ingest first' });
        b.setNow(T + 200);
        const diary = await b.engine.ensureDiary('2027-03-04');
        expect(diary).toMatchObject({
          path: 'diary/2027/03/2027-03-04.md',
          date: '2027-03-04',
          created: true,
        });
        expect((await b.engine.ensureDiary('2027-03-04')).created).toBe(false);
        expect((await b.engine.status()).uncommitted).toEqual([]);
        expect(await b.engine.commit({ message: 'nothing yet' })).toMatchObject({
          committed: false,
        });
        // The person's first words in it are uncommitted.
        await b.text.write(diary.id, '# 2027-03-04\n\nGlazed six bowls.\n', { mtime: T + 200 });
        await b.engine.index({ ids: [diary.id] });
        expect((await b.engine.status()).uncommitted).toEqual([{ id: diary.id, path: diary.path }]);
        await b.engine.commit({ message: 'session diary' });
        b.setNow(T + 300);
        await b.engine.saveNote('memos/a.md', '# A\n\nMore.\n', { message: 'update more' });
        const log = await b.engine.log();
        expectJsonSafe(log);
        expect(log.map((c) => c.message)).toEqual(['update more', 'ingest first']);
        expect(log[0]?.paths).toEqual(['memos/a.md']);
        expect((await b.engine.log({ all: true })).map((c) => c.op)).toEqual([
          'update',
          'session',
          'ingest',
        ]);
        expect((await b.engine.log({ op: 'ingest' })).map((c) => c.time)).toEqual([T + 100]);
        expect(
          (await b.engine.log({ note: 'memos/a.md', limit: 1 })).map((c) => c.message),
        ).toEqual(['update more']);
        expect((await b.engine.log({ note: a.id as string })).length).toBe(2);
        expect((await b.engine.log({ since: T + 150, until: T + 250, all: true })).length).toBe(1);
        expect(await b.engine.diaryPath('2027-03-04')).toEqual({
          path: 'diary/2027/03/2027-03-04.md',
          date: '2027-03-04',
          id: diary.id,
        });
        expect(await code(b.engine.diaryPath('2027-02-30'))).toBe('invalid-argument');
      },
    );

    it(
      'keeps an uncommitted edit uncommitted through a move and a link, for its own commit',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        const a = await b.engine.saveNote('memos/a.md', '# A\n\nfirst\n');
        const id = a.id as string;
        b.tick();
        // An edit from outside the engine, picked up by a pass: uncommitted.
        if (b.files) {
          await b.files.write('memos/a.md', '# A\n\nsecond\n', { mtime: T + 60 });
        } else {
          await b.text.write(id, '# A\n\nsecond\n', { mtime: T + 60 });
        }
        await b.engine.index();
        expect((await b.engine.status()).uncommitted.map((u) => u.id)).toEqual([id]);
        b.tick();
        const moved = await b.engine.move(id, 'memos/deep/a.md', { message: 'move it' });
        expect(moved.change.notes).toEqual([id]);
        await b.engine.createLink(id, 'memos/other.md', { message: 'link it' });
        expect((await b.engine.status()).uncommitted.map((u) => u.id)).toEqual([id]);
        const done = await b.engine.commit({ message: 'the edit' });
        expect(done.committed).toBe(true);
        expect(done.change?.notes).toEqual([id]);
        expect((await b.engine.status()).uncommitted).toEqual([]);
      },
    );

    it('reports status, and has no diary without a dated pattern', { timeout }, async () => {
      const b = await brain();
      await b.engine.index();
      const a = await b.engine.saveNote('memos/a.md', '# A\n\n[[b]]\n');
      await b.engine.commit();
      b.tick();
      await b.text.write(a.id as string, `${(await b.text.read(a.id as string)) as string}more\n`, {
        mtime: T + 30,
      });
      await b.engine.index();
      const status = await b.engine.status();
      expectJsonSafe(status);
      expect(status).toMatchObject({
        clientId: 'conformance-client',
        notes: { total: 1, memo: 1, dated: 0, source: 0 },
        dangling: 1,
        events: { edit: 2, mention: 1, read: 0 },
        changes: 1,
        uncommitted: [{ id: a.id, path: 'memos/a.md' }],
        unknown: [],
        missing: [],
      });
      expect(status.names.pending).toBe(status.events.name);
      // Activity leaves name records out: a fresh brain with only names has none.
      expect(status.activity).toEqual({ edit: 2, mention: 1, read: 0, total: 3 });
      expect(status.names.records).toBe(status.events.name);
      expect(status.names.records).toBeGreaterThan(0);
      expect(status.fold.cursor).toBe(status.fold.lastSeq);
      const named = await brain();
      await named.engine.index();
      await named.engine.move(
        (await named.engine.saveNote('memos/x.md', '# X\n')).id as string,
        'memos/y.md',
      );
      const before = await named.engine.status();
      expect(before.names.records).toBeGreaterThan(0);
      expect(before.activity.total).toBe(before.events.edit);
      const flat = await brain(configWith({}));
      expect(await code(flat.engine.diaryPath())).toBe('no-dated-pattern');
      expect(await code(flat.engine.ensureDiary())).toBe('no-dated-pattern');
    });

    it(
      'exports and imports the log, idempotently, to the same names and scores',
      { timeout },
      async () => {
        const a = await brain();
        await a.engine.index();
        await a.engine.saveNote('memos/x.md', '# X\n\n[[y]]\n', { message: 'ingest x' });
        a.tick(86_400);
        await a.engine.saveNote('memos/y.md', '# Y\n');
        await a.engine.readNote('memos/x.md');
        await a.engine.move('memos/x.md', 'memos/z.md');
        const text = await a.engine.exportLog();
        const lines = text
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { type: string; time?: number });
        expect(lines[0]).toEqual({
          type: 'format',
          version: 2,
          namesRevision: (await a.engine.names()).revision,
        });
        const timed = lines.filter((l) => l.type === 'log' || l.type === 'change');
        expect(timed.map((l) => l.time)).toEqual(
          [...timed.map((l) => l.time)].sort((p, q) => (p as number) - (q as number)),
        );
        expect(new Set(lines.map((l) => l.type))).toEqual(
          new Set(['format', 'name', 'log', 'change']),
        );

        const b = await brain();
        b.setNow(T + 86_400 * 2);
        const imported = await b.engine.importLog(text);
        expectJsonSafe(imported);
        expect(imported.converted).toBeNull();
        expect(imported.log.appended + imported.names.appended).toBe(
          await a.stores.events.lastSeq(),
        );
        expect(imported.changes.appended).toBe((await a.engine.log({ all: true })).length);
        expectScoresClose(await b.stores.scores.getAll(), await a.stores.scores.getAll());
        const tableOf = async (x: Brain) =>
          shapes((await refreshNames(x.stores.events, x.stores.names)).table.entries());
        expect(await tableOf(b)).toEqual(await tableOf(a));
        const again = await b.engine.importLog(text);
        expect(again.log).toEqual({ appended: 0, duplicates: imported.log.appended });
        expect(again.changes.appended).toBe(0);
        expect(await code(b.engine.importLog('not json\n'))).toBe('invalid-argument');
      },
    );

    it('converts a version 1 export on import', { timeout }, async () => {
      const b = await brain();
      b.setNow(T + 1000);
      const v1 = [
        { type: 'log', id: 'e1', kind: 'edit', item: 'memos/a.md', time: T, client: 'old' },
        { type: 'log', id: 'e2', kind: 'mention', item: 'some idea', time: T, client: 'old' },
        {
          type: 'log',
          id: 'r1',
          kind: 'rename',
          item: 'memos/a.md',
          to: 'memos/b.md',
          time: T + 10,
          client: 'old',
        },
        { type: 'log', id: 'e3', kind: 'edit', item: 'memos/b.md', time: T + 20, client: 'old' },
        {
          type: 'change',
          id: 'c1',
          time: T + 20,
          client: 'old',
          message: 'update b',
          op: 'update',
          paths: ['memos/b.md'],
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n');
      const result = await b.engine.importLog(v1);
      expect(result.converted).toMatchObject({
        events: 3,
        changes: 1,
        renames: { applied: 1, ignored: 0 },
      });
      const items = new Set((await b.entries()).map((e) => e.item));
      // The renamed note's history is one id; the dangling key is another.
      expect(items.size).toBe(2);
      const change = (await b.engine.log({ all: true }))[0];
      expect(change?.notes).toHaveLength(1);
      expect(items.has(change?.notes[0] as string)).toBe(true);
    });

    it('rebuilds to the same scores and index', { timeout }, async () => {
      const b = await brain();
      await b.engine.index();
      for (let i = 0; i < 5; i++) {
        b.tick(3_600);
        await b.engine.saveNote(`memos/n${i}.md`, `# N${i}\n\n[[n${i + 1}]] glaze ${i}\n`);
      }
      await b.engine.move('memos/n2.md', 'memos/deep/two.md');
      const scores = await b.stores.scores.getAll();
      const stats = await b.stores.terms.statistics();
      const state = await storedState(b);
      const rebuilt = await b.engine.index({ rebuild: true });
      expect(rebuilt).toMatchObject({ rebuilt: true, events: { edit: 0, mention: 0 } });
      expectScoresClose(await b.stores.scores.getAll(), scores);
      expect(await b.stores.terms.statistics()).toEqual(stats);
      expect(await storedState(b)).toEqual(state);
    });

    it(
      'counts a burst of saves once (the config burst window), and rebuilds when it changes',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        let id = '';
        for (let i = 0; i < 4; i++) {
          b.tick(600);
          id = (await b.engine.saveNote('memos/burst.md', `# Burst\n\nsave ${i}\n`)).id as string;
        }
        b.tick(3_600);
        await b.engine.saveNote('memos/burst.md', '# Burst\n\nlater\n');
        expect((await b.engine.status()).events.edit).toBe(5);
        expect((await b.stores.scores.foldState()).burstWindow).toBe(3600);
        const edits = (await b.entries()).filter((e) => e.kind === 'edit');
        const day = b.config.halfLives.day as number;
        const counted = [edits[0], edits[4]].map((e) => e?.time as number);
        expect((await b.stores.scores.getItem(id))?.day?.edit).toBeCloseTo(
          combineAll(counted.map((t) => eventScore(1, t, day))),
          6,
        );
        const off = createEngine({
          stores: b.stores,
          text: b.text,
          config: parseBrainConfig({
            clientId: 'conformance-client',
            roles: ROLES,
            burstWindow: 0,
          }),
          now: () => b.tick(0),
        });
        expect((await off.index()).rebuilt).toBe(true);
        expect((await b.stores.scores.foldState()).burstWindow).toBeUndefined();
      },
    );

    it('serializes concurrent calls', { timeout }, async () => {
      const b = await brain();
      await b.engine.index();
      const saves = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          b.engine.saveNote(`memos/p${i}.md`, `# P${i}\n\n[[p${(i + 1) % 8}]]\n`),
        ),
      );
      expect(saves.map((s) => s.status)).toEqual(Array(8).fill('saved'));
      expect((await b.engine.status()).notes.total).toBe(8);
      // p0 links to p1 before p1 exists: p1 claims the dangling target, so nothing dangles.
      expect(await b.engine.danglingLinks()).toEqual([]);
    });

    it('keeps one dangling target per name, named as first written', { timeout }, async () => {
      const b = await brain();
      await b.engine.index();
      await b.engine.saveNote(
        'memos/a.md',
        '# A\n\nSee [[Quartz  Garden.md]] and [[quartz garden]].\n',
      );
      await b.engine.saveNote('memos/b.md', '# B\n\nAlso [[quartz garden]].\n');
      const dangling = await b.engine.danglingLinks();
      expect(dangling.map((d) => [d.name, d.count])).toEqual([['Quartz Garden', 2]]);
      const hot = await b.engine.list('hot');
      expect(hot.results.find((r) => r.item === dangling[0]?.id)).toMatchObject({
        dangling: true,
        path: null,
        title: 'Quartz Garden',
      });
      expect((await b.engine.search('quartz')).results.every((r) => !r.dangling)).toBe(true);
      // Both notes render the link by the target's name.
      expect((await b.engine.readNote('memos/b.md', { record: false })).text).toBe(
        '# B\n\nAlso [[Quartz Garden]].\n',
      );
    });

    it(
      'searches change messages with the search tokenizer, newest first',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        const messages = [
          'ingest planting notes for tomatoes',
          'update the compost heap',
          'session: planted Tomato seedlings',
        ];
        for (const [i, message] of messages.entries()) {
          b.tick();
          await b.engine.saveNote(`memos/${'abc'[i]}.md`, '# X\n', { message });
        }
        b.tick();
        await b.engine.saveNote('diary/2027/01/2027-01-05.md', '# Day\n', {
          message: 'tomato diary',
        });
        const find = async (opts: Parameters<Engine['log']>[0]) =>
          (await b.engine.log(opts)).map((c) => c.message);
        expect(await find({ query: 'tomato' })).toEqual([messages[2], messages[0]]);
        expect(await find({ query: 'tomato', all: true })).toEqual([
          'tomato diary',
          messages[2],
          messages[0],
        ]);
        expect(await find({ query: 'tomato compost' })).toEqual([]);
        expect(await find({ query: '"tomato seedlings"' })).toEqual([messages[2]]);
        expect(await find({ query: 'tomato', limit: 1 })).toEqual([messages[2]]);
        expect(await find({ query: '   ' })).toHaveLength(3);
      },
    );

    it('gives a note a second name with a link object', { timeout }, async () => {
      const b = await brain();
      await b.engine.index();
      const agents = await b.engine.saveNote('memos/AGENTS.md', '# Agents\n\nStanding rules.\n');
      const linked = await b.engine.createLink('memos/AGENTS.md', 'memos/CLAUDE.md');
      expectJsonSafe(linked);
      expect(linked).toMatchObject({
        status: 'linked',
        link: {
          path: 'memos/CLAUDE.md',
          target: agents.id,
          targetPath: 'memos/AGENTS.md',
          broken: false,
        },
      });
      const via = await b.engine.readNote('memos/CLAUDE.md');
      expect(via).toMatchObject({
        id: agents.id,
        path: 'memos/CLAUDE.md',
        notePath: 'memos/AGENTS.md',
      });
      expect((await b.entries()).filter((e) => e.kind === 'read').map((e) => e.item)).toEqual([
        agents.id,
      ]);
      expect(via.aliases).toEqual(['memos/CLAUDE.md']);
      // A link typed with the link's name stores the note's id, and renders as the note's name.
      await b.engine.saveNote('memos/x.md', '# X\n\nRead [[CLAUDE]].\n');
      expect((await b.engine.readNote('memos/x.md', { record: false })).text).toBe(
        '# X\n\nRead [[AGENTS]].\n',
      );
      // Saving through the link edits the one note.
      const edited = await b.engine.saveNote('memos/CLAUDE.md', '# Agents\n\nNew rules.\n', {
        baseHash: via.hash,
      });
      expect(edited).toMatchObject({ status: 'saved', id: agents.id });
      expect(await code(b.engine.deleteNote('memos/CLAUDE.md'))).toBe('invalid-argument');
      await b.engine.move('memos/AGENTS.md', 'memos/rules.md');
      expect((await b.engine.links())[0]).toMatchObject({
        targetPath: 'memos/rules.md',
        broken: false,
      });
      await b.engine.deleteNote('memos/rules.md');
      expect((await b.engine.brokenLinks()).map((l) => l.path)).toEqual(['memos/CLAUDE.md']);
      const unlinked = await b.engine.deleteLink('memos/CLAUDE.md');
      expect(unlinked.status).toBe('unlinked');
      expect(await b.engine.links()).toEqual([]);
    });

    it(
      'returns the outline: folders with roles and counts, notes, second names, no excluded folder',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        const save = (path: string, text: string) => b.engine.saveNote(path, text);
        const basil = await save('memos/garden/Basil.md', '# Sweet basil\n');
        await save('memos/garden/sub/thyme.md', '# Thyme\n');
        await save('memos/Zinnia.md', '# Zinnia\n');
        const apple = await save('memos/apple.md', '# Apple\n');
        await save('memos/Éclair.md', '# Éclair\n');
        await save('memos/Garden.md', '# Garden, the note\n');
        await save('sources/lantern.md', '# Lantern\n');
        await save('diary/2027/03/2027-03-04.md', '# 2027-03-04\n');
        await save('memos/hush/quiet.md', '# Quiet\n');
        await save('memos/hush/deep/still.md', '# Still\n');
        await b.engine.createLink('memos/apple.md', 'memos/garden/Apple pie.md');
        await b.engine.createLink('memos/hush/quiet.md', 'memos/to-quiet.md');
        await b.engine.createLink('memos/Zinnia.md', 'memos/gone.md');
        await b.engine.deleteNote('memos/Zinnia.md');
        // `memos/hush/` becomes excluded: it, its notes and the link into it disappear.
        const hidden = configWith({ ...ROLES, excluded: ['private/', 'memos/hush/'] });
        await applyConfigChange({ stores: b.stores, text: b.text, from: b.config, to: hidden });
        const e = createEngine({ stores: b.stores, text: b.text, config: hidden, now: b.clock });

        const tree = await e.tree();
        expectJsonSafe(tree);
        expect(JSON.stringify(tree)).not.toMatch(/hush|quiet|still|to-quiet/i);
        expect(tree.namesRevision).toBe(
          (await e.readNote('memos/apple.md', { record: false })).namesRevision,
        );
        type Row = [string, string, string | null, number?, number?];
        const rows: Row[] = [];
        const visit = (f: TreeFolder) => {
          rows.push(['folder', f.path, f.role, f.notes, f.total]);
          for (const x of f.entries ?? []) {
            if (x.kind === 'folder') visit(x);
            else rows.push([x.kind, x.path, x.role]);
          }
        };
        visit(tree.root);
        expect(rows).toEqual([
          ['folder', '', null, 0, 7],
          ['folder', 'diary', 'dated', 0, 1],
          ['folder', 'diary/2027', 'dated', 0, 1],
          ['folder', 'diary/2027/03', 'dated', 1, 1],
          ['note', 'diary/2027/03/2027-03-04.md', 'dated'],
          ['folder', 'memos', 'memo', 3, 5],
          // `garden` the folder before `Garden.md` the note; then by case-folded name.
          ['folder', 'memos/garden', 'memo', 1, 2],
          ['folder', 'memos/garden/sub', 'memo', 1, 1],
          ['note', 'memos/garden/sub/thyme.md', 'memo'],
          ['link', 'memos/garden/Apple pie.md', 'memo'],
          ['note', 'memos/garden/Basil.md', 'memo'],
          ['note', 'memos/apple.md', 'memo'],
          ['note', 'memos/Garden.md', 'memo'],
          ['link', 'memos/gone.md', null],
          ['note', 'memos/Éclair.md', 'memo'],
          ['folder', 'sources', 'source', 1, 1],
          ['note', 'sources/lantern.md', 'source'],
        ]);
        const memos = tree.root.entries?.[1] as TreeFolder;
        expect(memos.entries?.[0]).toMatchObject({ kind: 'folder', name: 'garden', folders: 1 });
        const gardenFolder = memos.entries?.[0] as TreeFolder;
        expect(gardenFolder.entries?.slice(1)).toEqual([
          {
            kind: 'link',
            id: expect.stringMatching(/^l_/),
            name: 'Apple pie.md',
            path: 'memos/garden/Apple pie.md',
            target: apple.id,
            targetPath: 'memos/apple.md',
            broken: false,
            title: 'Apple',
            role: 'memo',
          },
          {
            kind: 'note',
            id: basil.id,
            name: 'Basil.md',
            path: 'memos/garden/Basil.md',
            role: 'memo',
            title: 'Sweet basil',
          },
        ]);
        expect((memos.entries ?? []).find((x) => x.path === 'memos/gone.md')).toMatchObject({
          broken: true,
          targetPath: null,
          title: null,
        });

        // A subtree, by path or id, and a depth limit.
        const sub = await e.tree({ folder: 'memos/garden', depth: 1 });
        expect(sub.root).toMatchObject({
          path: 'memos/garden',
          name: 'garden',
          notes: 1,
          total: 2,
        });
        expect(
          sub.root.entries?.map((x) => [x.path, x.kind === 'folder' ? x.entries : '-']),
        ).toEqual([
          ['memos/garden/sub', null],
          ['memos/garden/Apple pie.md', '-'],
          ['memos/garden/Basil.md', '-'],
        ]);
        expect((await e.tree({ folder: sub.root.id })).root).toEqual(
          (await e.tree({ folder: 'memos/garden/' })).root,
        );
        expect((await e.tree({ depth: 0 })).root).toMatchObject({ total: 7, entries: null });
        // An excluded or missing folder is refused without naming it.
        expect(await code(e.tree({ folder: 'memos/hush' }))).toBe('excluded');
        expect(await code(e.tree({ folder: 'private' }))).toBe('excluded');
        expect(await code(e.tree({ folder: 'memos/none' }))).toBe('not-found');
        expect(await code(e.tree({ folder: 'memos/apple.md' }))).toBe('not-found');
        expect(await code(e.tree({ depth: -1 }))).toBe('invalid-argument');
        expect(await code(e.tree({ depth: 1.5 }))).toBe('invalid-argument');
        // An empty folder is kept: a host may hide it.
        await e.move('memos/garden/sub/thyme.md', 'memos/thyme.md');
        expect((await e.tree({ folder: 'memos/garden/sub' })).root).toMatchObject({
          notes: 0,
          total: 0,
          folders: 0,
          entries: [],
        });
        // Reading the outline logs nothing.
        const before = await b.entries();
        await e.tree();
        expect(await b.entries()).toEqual(before);
      },
    );

    it(
      'reports the guidance places, and adds them only when asked: searchable, never active',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        await b.engine.saveNote('memos/kiln.md', '# Kiln\n\nGlaze firing notes.\n');
        const before = await b.engine.guidance();
        expectJsonSafe(before);
        expect(before).toEqual({
          patterns: [],
          missingPatterns: ['AGENTS.md', 'preferences/', 'skills/'],
          places: [
            { path: 'AGENTS.md', object: 'note', state: 'missing', id: null, role: null },
            { path: 'preferences', object: 'folder', state: 'missing', id: null, role: null },
            { path: 'skills', object: 'folder', state: 'missing', id: null, role: null },
          ],
          complete: false,
        });
        // Asking changes nothing.
        expect((await b.engine.tree()).root.entries?.map((e) => e.path)).toEqual(['memos']);

        b.tick();
        const events = await b.entries();
        const made = await b.engine.createGuidance({ message: 'add guidance for agents' });
        expectJsonSafe(made);
        expect(made).toMatchObject({
          addedPatterns: ['AGENTS.md', 'preferences/', 'skills/'],
          addedMemoPattern: null,
          created: ['AGENTS.md', 'preferences', 'skills'],
          change: { message: 'add guidance for agents' },
          status: { complete: true, patterns: ['AGENTS.md', 'preferences/', 'skills/'] },
        });
        expect(b.engine.config.roles.guide).toEqual(['AGENTS.md', 'preferences/', 'skills/']);
        expect(b.engine.config.roles.memo).toEqual(['memos/']);
        // Making them logged no event: guide notes are not scored items.
        expect(await b.entries()).toEqual(events);
        const tree = await b.engine.tree();
        expect(
          tree.root.entries?.map((e) => [e.path, e.role, e.kind === 'folder' ? e.total : '-']),
        ).toEqual([
          ['memos', 'memo', 1],
          ['preferences', 'guide', 0],
          ['skills', 'guide', 0],
          ['AGENTS.md', 'guide', '-'],
        ]);

        // Guide notes: edits log nothing, reads are logged, never in the lists,
        // and search ranks them by relevance alone.
        await b.engine.saveNote('preferences/glazes.md', '# Glazes\n\nCeladon glaze firing.\n');
        await b.engine.saveNote('skills/firing/SKILL.md', '# Firing\n\nKiln firing steps.\n');
        expect((await b.entries()).length).toBe(events.length);
        const read = await b.engine.readNote('AGENTS.md');
        expect(read).toMatchObject({ role: 'guide', recorded: true });
        expect((await b.entries()).filter((e) => e.kind === 'read').map((e) => e.item)).toEqual([
          read.id,
        ]);
        await b.engine.readNote('memos/kiln.md');
        for (const mode of ['hot', 'trending', 'neglected'] as const) {
          const list = await b.engine.list(mode);
          expect(
            list.results.every((r) => r.role !== 'guide'),
            mode,
          ).toBe(true);
        }
        const found = await b.engine.search('firing', { mode: 'hot' });
        expect(found.results.map((r) => r.path).sort()).toEqual([
          'memos/kiln.md',
          'preferences/glazes.md',
          'skills/firing/SKILL.md',
        ]);
        const agents = await b.engine.search('agent instructions', { mode: 'hot' });
        const hit = agents.results.find((r) => r.path === 'AGENTS.md');
        expect(hit?.components.kinds).toEqual({});
        expect((await b.engine.status()).notes).toMatchObject({ guide: 3, memo: 1 });

        // A second call has nothing to do.
        const again = await b.engine.createGuidance();
        expect(again).toMatchObject({ addedPatterns: [], created: [], change: null });
      },
    );

    it(
      'gives an agent its guidance: the instructions read and logged, the lists with one line each',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        // Nothing yet: a normal state, not an error, and nothing is logged.
        const empty = await b.engine.guide();
        expectJsonSafe(empty);
        expect(empty).toMatchObject({
          instructions: null,
          preferences: [],
          skills: [],
          looseSkillFiles: [],
          status: { complete: false },
        });
        expect(await b.entries()).toEqual([]);

        await b.engine.createGuidance();
        await b.engine.saveNote('memos/kiln.md', '# Kiln\n\nGlaze firing notes.\n');
        const agents = '# Instructions\n\nCheck [[memos/kiln]] before firing.\n';
        const agentsSaved = await b.engine.saveNote('AGENTS.md', agents, {
          baseHash: (await b.engine.readNote('AGENTS.md', { record: false })).hash,
        });
        await b.engine.saveNote(
          'preferences/commit-messages.md',
          '---\ntitle: Commit messages\ndescription: "Short subject, then why."\n---\n\nLong body that is never listed.\n',
        );
        await b.engine.saveNote(
          'preferences/editor/tabs.md',
          '# Tabs\n\nUse two spaces. Never tabs, except in [[memos/kiln]] tables. More text here.\n',
        );
        await b.engine.saveNote('preferences/bare.md', '# Bare\n');
        await b.engine.saveNote(
          'skills/release/SKILL.md',
          '---\nname: release\ndescription: Cut a release and tag it.\n---\n\n# Release\n\nSteps follow.\n',
        );
        await b.engine.saveNote('skills/release/checklist.md', '# Checklist\n\nTick each.\n');
        await b.engine.saveNote('skills/release/notes/extra.md', '# Extra\n');
        await b.engine.saveNote('skills/draft/plan.md', '# Plan\n\nNo skill file yet.\n');
        await b.engine.saveNote('skills/loose.md', '# Loose\n');
        b.tick();
        const events = await b.entries();

        const view = await b.engine.guide();
        expectJsonSafe(view);
        expect(view.instructions).toEqual({
          id: agentsSaved.status === 'saved' ? agentsSaved.id : '',
          path: 'AGENTS.md',
          title: 'Instructions',
          // As a reader sees it: the link by its name.
          text: '# Instructions\n\nCheck [[kiln]] before firing.\n',
          absent: false,
          hash: agentsSaved.status === 'saved' ? agentsSaved.hash : '',
          recorded: true,
        });
        expect(view.preferences.map((p) => [p.path, p.title, p.description])).toEqual([
          ['preferences/bare.md', 'Bare', null],
          ['preferences/commit-messages.md', 'Commit messages', 'Short subject, then why.'],
          ['preferences/editor/tabs.md', 'Tabs', 'Use two spaces.'],
        ]);
        for (const p of view.preferences) expect(p.id).toMatch(/^n_/);
        expect(view.skills).toEqual([
          {
            id: expect.stringMatching(/^n_/),
            path: 'skills/release/SKILL.md',
            title: 'Release',
            description: 'Cut a release and tag it.',
            name: 'release',
            folder: 'skills/release',
            files: ['skills/release/checklist.md', 'skills/release/notes/extra.md'],
          },
        ]);
        expect(view.looseSkillFiles).toEqual(['skills/draft/plan.md', 'skills/loose.md']);
        expect(view.status.complete).toBe(true);
        // One read event, for the instructions note, dated now; the lists log nothing.
        const after = await b.entries();
        expect(after.slice(0, events.length)).toEqual(events);
        expect(after.slice(events.length)).toEqual([
          { kind: 'read', item: view.instructions?.id, time: b.clock() },
        ]);
        // Guide notes stay out of the activation lists.
        for (const mode of ['hot', 'trending', 'neglected'] as const) {
          const list = await b.engine.list(mode);
          expect(list.results.every((r) => r.role !== 'guide')).toBe(true);
        }
        // Not recording: the same view, nothing logged.
        b.tick();
        const quiet = await b.engine.guide({ record: false });
        expect(quiet.instructions).toMatchObject({ recorded: false, path: 'AGENTS.md' });
        expect({ ...quiet, instructions: null }).toEqual({ ...view, instructions: null });
        expect(await b.entries()).toEqual(after);

        // Excluded notes never appear: a folder of preferences excluded later.
        await b.engine.saveNote('preferences/private/secret-otter.md', '# Otter\n\nHidden.\n');
        await b.engine.saveNote('skills/hush/SKILL.md', '# Hush\n\nQuiet skill.\n');
        expect((await b.engine.guide({ record: false })).preferences).toHaveLength(4);
        const roles = b.engine.config.roles;
        const hidden = configWith({
          ...roles,
          excluded: [...(roles.excluded ?? []), 'preferences/private/', 'skills/hush/'],
        });
        await applyConfigChange({
          stores: b.stores,
          text: b.text,
          from: b.engine.config,
          to: hidden,
        });
        const e = createEngine({ stores: b.stores, text: b.text, config: hidden, now: b.clock });
        const fenced = await e.guide({ record: false });
        expect(JSON.stringify(fenced)).not.toMatch(/otter|hidden|hush|quiet/i);
        expect(fenced.preferences.map((p) => p.path)).toEqual(view.preferences.map((p) => p.path));
        expect(fenced.skills.map((x) => x.name)).toEqual(['release']);

        // The guide role names the instructions: another root guide note when AGENTS.md is gone.
        const other = await brain(configWith({ ...ROLES, guide: ['CLAUDE.md'] }));
        await other.engine.index();
        await other.engine.saveNote('CLAUDE.md', 'Plain words first. Then more.\n');
        await other.engine.saveNote('AGENTS.md', '# Not guidance here\n').catch(() => null);
        const g = await other.engine.guide({ record: false });
        expect(g.instructions).toMatchObject({ path: 'CLAUDE.md', recorded: false });
        expect(g.preferences).toEqual([]);
      },
    );

    it(
      'makes an empty folder: a slug name, in a folder that exists, not taken, not excluded',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        await b.engine.saveNote('memos/basil.md', '# Basil\n');
        b.tick();
        const events = await b.entries();
        const seq = await b.stores.events.lastSeq();
        const made = await b.engine.createFolder('memos', 'herb-garden');
        expectJsonSafe(made);
        expect(made).toMatchObject({ path: 'memos/herb-garden' });
        expect(made.id).toMatch(/^f_/);
        expect(made.namesRevision).toBeGreaterThan(0);
        // One name record, and no event.
        expect(await b.entries()).toEqual(events);
        const logged = await b.stores.events.readAfter(seq);
        expect(logged).toHaveLength(1);
        expect(logged[0]).toMatchObject({
          kind: 'name',
          record: { op: 'create', object: 'folder', id: made.id, name: 'herb-garden' },
        });
        expect((await b.engine.folders()).map((f) => f.path)).toEqual([
          'memos',
          'memos/herb-garden',
        ]);
        const tree = await b.engine.tree({ folder: 'memos' });
        expect(tree.root.entries?.find((e) => e.id === made.id)).toMatchObject({
          kind: 'folder',
          path: 'memos/herb-garden',
          total: 0,
          role: 'memo',
        });
        // At the top level, by id, and a conventional name.
        expect(await b.engine.createFolder('', 'projects')).toMatchObject({ path: 'projects' });
        expect(await b.engine.createFolder(made.id, 'README')).toMatchObject({
          path: 'memos/herb-garden/README',
        });

        // Refused: a name taken (compared ignoring capitals; a note's file name too).
        expect(await code(b.engine.createFolder('memos', 'herb-garden'))).toBe('exists');
        await b.engine.saveNote('memos/Seeds.md', '# Seeds\n');
        expect(await b.engine.createFolder('memos', 'seeds')).toMatchObject({
          path: 'memos/seeds',
        });
        expect(await code(b.engine.createFolder('', 'MEMOS'))).toBe('invalid-path');
        expect(await code(b.engine.createFolder('', 'memos'))).toBe('exists');
        // Not a slug.
        for (const bad of ['Herbs', 'herb garden', 'herb--garden', 'a/b', '', 'herbs.md', '-x']) {
          expect(await code(b.engine.createFolder('memos', bad)), bad).toBe('invalid-path');
        }
        // No such parent, or one that is not a folder.
        expect(await code(b.engine.createFolder('memos/nowhere', 'x'))).toBe('not-found');
        expect(await code(b.engine.createFolder('memos/basil.md', 'x'))).toBe('not-found');
        // Excluded: never made, and nothing about it is logged.
        const last = await b.stores.events.lastSeq();
        expect(await code(b.engine.createFolder('private', 'x'))).toBe('excluded');
        expect(await code(b.engine.createFolder('', 'private'))).toBe('excluded');
        expect(await b.stores.events.lastSeq()).toBe(last);
      },
    );

    it(
      'adds guidance to a second brain with no roles, or around an excluded place',
      { timeout },
      async () => {
        const none = await brain(configWith({}));
        await none.engine.index();
        await none.engine.saveNote('AGENTS.md', '# Rules\n');
        await none.engine.saveNote('notes/pot.md', '# Pot\n');
        await none.engine.readNote('AGENTS.md');
        expect((await none.engine.list('hot')).results.map((r) => r.path)).toContain('AGENTS.md');
        const status = await none.engine.guidance();
        expect(status.places[0]).toMatchObject({
          path: 'AGENTS.md',
          state: 'present',
          role: 'memo',
        });
        const made = await none.engine.createGuidance();
        expect(made).toMatchObject({ addedMemoPattern: '**', created: ['preferences', 'skills'] });
        expect(none.engine.config.roles).toMatchObject({
          memo: ['**'],
          guide: ['AGENTS.md', 'preferences/', 'skills/'],
        });
        expect((await none.engine.readNote('notes/pot.md', { record: false })).role).toBe('memo');
        expect((await none.engine.readNote('AGENTS.md', { record: false })).role).toBe('guide');
        expect((await none.engine.list('hot')).results.map((r) => r.path)).not.toContain(
          'AGENTS.md',
        );

        const fenced = await brain(configWith({ ...ROLES, excluded: ['private/', 'skills/'] }));
        await fenced.engine.index();
        const s = await fenced.engine.guidance();
        expect(s.missingPatterns).toEqual(['AGENTS.md', 'preferences/']);
        expect(s.places[2]).toMatchObject({ path: 'skills', state: 'blocked', role: 'excluded' });
        const r = await fenced.engine.createGuidance();
        expect(r.created).toEqual(['AGENTS.md', 'preferences']);
        expect(r.status.complete).toBe(true);
      },
    );

    it(
      'round-trips visible text: what is saved reads back, and respelling a link is no change',
      { timeout },
      async () => {
        const b = await brain();
        await b.engine.index();
        await b.engine.saveNote('memos/tea.md', '# Tea\n');
        await b.engine.saveNote('memos/garden/tea.md', '# Garden tea\n');
        const text =
          '# Notes\n\n[[memos/tea]] and [[memos/garden/tea#Brew|the garden one]] and `[[code]]`.\n';
        const saved = await b.engine.saveNote('memos/notes.md', text);
        const view = await b.engine.readNote('memos/notes.md', { record: false });
        expect(view.text).toBe(text);
        expect(view.hash).toBe(saved.status === 'saved' ? saved.hash : '');
        // Another spelling of the same targets reads back to the same stored form.
        const other =
          '# Notes\n\n[[MEMOS/Tea.md]] and [[garden/tea#Brew|the garden one]] and `[[code]]`.\n';
        const again = await b.engine.saveNote('memos/notes.md', other, { baseHash: view.hash });
        expect(again).toMatchObject({ status: 'unchanged', hash: view.hash });
        // Once the shared name is unique, the bare name is the spelling.
        await b.engine.move('memos/garden/tea.md', 'memos/garden/brew.md');
        const after = await b.engine.readNote('memos/notes.md', { record: false });
        expect(after.hash).toBe(view.hash);
        expect(after.text).toBe(
          '# Notes\n\n[[tea]] and [[brew#Brew|the garden one]] and `[[code]]`.\n',
        );
        // Text rendered at the old names still saves to the same links (`asOf`).
        expect(
          await b.engine.saveNote('memos/notes.md', view.text, {
            asOf: view.namesRevision,
            baseHash: view.hash,
          }),
        ).toMatchObject({ status: 'unchanged' });
      },
    );

    it(
      'property: renames and moves of notes and folders change no stored hash, link or score',
      { timeout: timeout * 4 },
      async () => {
        const names = ['alpha', 'beta', 'gamma', 'delta'];
        const folders = ['memos/a', 'memos/b', 'memos/a/c'];
        const op = fc.oneof(
          fc.record({
            kind: fc.constant('note' as const),
            from: fc.nat(3),
            folder: fc.nat(2),
            name: fc.nat(5),
          }),
          fc.record({ kind: fc.constant('folder' as const), from: fc.nat(2), to: fc.nat(5) }),
        );
        await fc.assert(
          fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 6 }), async (ops) => {
            const b = await brain();
            await b.engine.index();
            const ids: string[] = [];
            for (const [i, n] of names.entries()) {
              const links = names
                .filter((m) => m !== n)
                .map((m) => `[[${m}]]`)
                .join(' ');
              const saved = await b.engine.saveNote(
                `${folders[i % 3]}/${n}.md`,
                `# ${n}\n\n${links}\n`,
              );
              ids.push(saved.id as string);
            }
            const state = await storedState(b);
            const scores = await b.stores.scores.getAll();
            for (const o of ops) {
              try {
                if (o.kind === 'note') {
                  const at = (await b.engine.readNote(ids[o.from] as string, { record: false }))
                    .path;
                  void at;
                  const folder = (await b.engine.folders())
                    .map((f) => f.path)
                    .filter((p) => p !== 'memos');
                  const dest = folder[o.folder % Math.max(1, folder.length)] ?? 'memos';
                  await b.engine.move(
                    ids[o.from] as string,
                    `${dest}/${['x', 'y', 'alpha', 'Beta', 'z', 'gamma'][o.name]}.md`,
                  );
                } else {
                  const all = (await b.engine.folders())
                    .map((f) => f.path)
                    .filter((p) => p !== 'memos');
                  const from = all[o.from % Math.max(1, all.length)];
                  if (from === undefined) continue;
                  const to = [
                    'memos/q',
                    'memos/a/q',
                    'memos/r',
                    'memos/b/q',
                    'memos/b/r/s',
                    'memos/a/c/q',
                  ][o.to] as string;
                  await b.engine.move(from, to);
                }
              } catch (error) {
                if (!(error instanceof EngineError)) throw error;
              }
            }
            expect(await storedState(b)).toEqual(state);
            expectScoresClose(await b.stores.scores.getAll(), scores);
            for (const id of ids) {
              const view = await b.engine.readNote(id, { record: false });
              expect(view.links.every((l) => !l.dangling)).toBe(true);
              // What a host shows reads back to the same stored form.
              const re = await b.engine.saveNote(id, view.text, { baseHash: view.hash });
              expect(re.status).toBe('unchanged');
            }
          }),
          { numRuns: runs },
        );
      },
    );

    it(
      'property: the index after any edits, creates, renames, moves, deletes and links is what a rebuild makes',
      { timeout: timeout * 4 },
      async () => {
        const words = ['alpha', 'beta', 'Gamma', 'delta', 'later idea', 'deep/alpha'];
        const op = fc.oneof(
          fc.record({
            kind: fc.constant('save' as const),
            k: fc.nat(5),
            links: fc.array(fc.nat(5), { maxLength: 3 }),
          }),
          fc.record({ kind: fc.constant('create' as const), name: fc.nat(5), folder: fc.nat(2) }),
          fc.record({
            kind: fc.constant('move' as const),
            k: fc.nat(5),
            name: fc.nat(5),
            folder: fc.nat(2),
          }),
          fc.record({ kind: fc.constant('folder' as const), from: fc.nat(2), to: fc.nat(2) }),
          fc.record({ kind: fc.constant('delete' as const), k: fc.nat(5) }),
          fc.record({ kind: fc.constant('link' as const), k: fc.nat(5), name: fc.nat(5) }),
        );
        const folders = ['memos', 'memos/a', 'memos/a/b'];
        const derived = async (b: Brain) => {
          const notes = await b.stores.notes.listNotes();
          const out: unknown[] = [];
          for (const n of notes) {
            out.push({
              ...n,
              links: await b.stores.notes.linksFrom(n.id),
              backlinks: await b.stores.notes.backlinks(n.id),
              sections: await b.stores.terms.sectionsOf(n.id),
            });
          }
          return {
            notes: out,
            dangling: await b.stores.notes.danglingTargets(),
            stats: await b.stores.terms.statistics(),
          };
        };
        await fc.assert(
          fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 10 }), async (ops) => {
            const b = await brain();
            await b.engine.index();
            const ids: string[] = [];
            for (const [i, w] of words.slice(0, 4).entries()) {
              const saved = await b.engine.saveNote(
                `${folders[i % 3]}/${w}.md`,
                `# ${w}\n\n[[${words[(i + 1) % 4]}]] glaze ${i}\n`,
              );
              ids.push(saved.id as string);
            }
            for (const o of ops) {
              b.tick(3_700);
              try {
                const id = ids[((o as { k?: number }).k ?? 0) % ids.length] as string;
                if (o.kind === 'save') {
                  const view = await b.engine.readNote(id, { record: false });
                  const links = o.links.map((l) => `[[${words[l]}]]`).join(' ');
                  await b.engine.saveNote(id, `${view.text}\nmore ${links}\n`, {
                    asOf: view.namesRevision,
                  });
                } else if (o.kind === 'create') {
                  const saved = await b.engine.saveNote(
                    `${folders[o.folder]}/new ${words[o.name]?.replace('/', ' ')}.md`,
                    `# New\n\n[[${words[o.name]}]] [[${words[(o.name + 2) % 6]}]]\n`,
                  );
                  if (saved.status === 'saved') ids.push(saved.id as string);
                } else if (o.kind === 'move') {
                  await b.engine.move(
                    id,
                    `${folders[o.folder]}/${['x', 'beta', 'Alpha', 'y', 'z', 'q'][o.name]}.md`,
                  );
                } else if (o.kind === 'folder') {
                  const all = (await b.engine.folders())
                    .map((f) => f.path)
                    .filter((p) => p !== 'memos');
                  const from = all[o.from % Math.max(1, all.length)];
                  if (from !== undefined)
                    await b.engine.move(from, ['memos/q', 'memos/r/s', 'memos/t'][o.to] as string);
                } else if (o.kind === 'delete') {
                  await b.engine.deleteNote(id);
                } else {
                  await b.engine.createLink(
                    id,
                    `memos/${['ln', 'alpha', 'other', 'beta', 'l2', 'l3'][o.name]}.md`,
                  );
                }
              } catch (error) {
                if (!(error instanceof EngineError)) throw error;
              }
            }
            const before = await derived(b);
            // A full pass finds nothing the engine's own passes left undone.
            const again = await b.engine.index();
            expect(again).toMatchObject({ indexed: 0, removed: 0, rerendered: 0 });
            expect(await derived(b)).toEqual(before);
            await b.engine.index({ rebuild: true });
            expect(await derived(b)).toEqual(before);
          }),
          { numRuns: runs },
        );
      },
    );

    describe('a working folder', () => {
      const wf = async () => {
        const b = await brain();
        if (!b.files) return null;
        return { ...b, files: b.files };
      };

      it(
        'adopts a new file, but reports a missing and an unknown file together',
        { timeout },
        async () => {
          const b = await wf();
          if (!b) return;
          await b.files.write('memos/kettle.md', '# Kettle\n\nSee [[teapot]].\n', {
            mtime: T - 100,
          });
          await b.files.write('memos/teapot.md', '# Teapot\n', { mtime: T - 100 });
          const first = await b.engine.index();
          expect(first).toMatchObject({
            baseline: true,
            indexed: 2,
            events: { edit: 0, mention: 0 },
          });
          expect(first.adopted.map((a) => a.path).sort()).toEqual([
            'memos/kettle.md',
            'memos/teapot.md',
          ]);
          const kettle = await b.engine.readNote('memos/kettle.md', { record: false });
          expect(kettle.links.map((l) => l.path)).toEqual(['memos/teapot.md']);
          b.tick();
          // A file renamed with another tool: missing plus unknown, both reported, nothing changes.
          await b.files.rename('memos/teapot.md', 'memos/pot.md');
          const pass = await b.engine.index();
          expect(pass.unknown).toEqual(['memos/pot.md']);
          expect(pass.missing.map((m) => m.path)).toEqual(['memos/teapot.md']);
          expect(pass.adopted).toEqual([]);
          expect((await b.engine.status()).missing.map((m) => m.path)).toEqual(['memos/teapot.md']);
          // Putting it back, or `mv`, settles it.
          await b.files.rename('memos/pot.md', 'memos/teapot.md');
          expect((await b.engine.index()).missing).toEqual([]);
          // A new file alone is picked up as a new note, and its edit is logged.
          await b.files.write('memos/cup.md', '# Cup\n\nNext to [[kettle]] and [[saucer]].\n', {
            mtime: b.tick(0),
          });
          const adopt = await b.engine.index();
          expect(adopt.adopted.map((a) => a.path)).toEqual(['memos/cup.md']);
          expect(adopt.events).toEqual({ edit: 1, mention: 2 });
          // An excluded file is never adopted or reported.
          await b.files.write('private/secret.md', '# Secret\n');
          const quiet = await b.engine.index();
          expect(JSON.stringify([quiet, await b.engine.status()])).not.toContain('secret');
        },
      );

      it(
        'respells the files that link to a moved note, and that is not an edit',
        { timeout },
        async () => {
          const b = await wf();
          if (!b) return;
          await b.engine.index();
          const tea = await b.engine.saveNote('memos/tea.md', '# Tea\n');
          await b.engine.saveNote('memos/garden.md', '# Garden\n\n[[tea]] and [[Tea|my tea]].\n');
          await b.engine.commit();
          const seq = await b.stores.events.lastSeq();
          const moved = await b.engine.move('memos/tea.md', 'memos/herbs/infusion.md');
          expect(moved.respelled).toMatchObject({
            moved: [{ id: tea.id, from: 'memos/tea.md', to: 'memos/herbs/infusion.md' }],
          });
          expect(await b.files.read('memos/herbs/infusion.md')).toBe('# Tea\n');
          expect(await b.files.read('memos/garden.md')).toBe(
            '# Garden\n\n[[infusion]] and [[infusion|my tea]].\n',
          );
          const pass = await b.engine.index();
          expect(pass.events).toEqual({ edit: 0, mention: 0 });
          expect((await b.engine.status()).uncommitted).toEqual([]);
          expect((await b.stores.events.readAfter(seq)).filter((e) => e.kind !== 'name')).toEqual(
            [],
          );
          // An edit in progress is respelled too, and stays an edit.
          await b.files.write('memos/garden.md', '# Garden\n\n[[infusion]] daily.\n', {
            mtime: b.tick(),
          });
          const edits = (await b.engine.status()).events.edit;
          await b.engine.move('memos/herbs/infusion.md', 'memos/herbs/tisane.md');
          expect(await b.files.read('memos/garden.md')).toBe('# Garden\n\n[[tisane]] daily.\n');
          await b.engine.index();
          expect((await b.engine.status()).events.edit).toBe(edits + 1);
          expect((await b.engine.status()).uncommitted.map((u) => u.path)).toEqual([
            'memos/garden.md',
          ]);
        },
      );
    });

    describe('sync', () => {
      const hashOf = (text: string) => contentHash(text);

      it('refuses a malformed response without repeating its text', { timeout }, async () => {
        const b = await brain();
        await b.engine.index();
        const prepared = await b.engine.prepareSync();
        const bad = {
          mutation: 1,
          notes: [{ id: 'n_0000000000000000', hash: 'nope', text: 'secret text' }],
        } as unknown as SyncResponse;
        const error = await b.engine.applySync(prepared, bad).catch((e: unknown) => e as Error);
        expect(error).toMatchObject({ code: 'invalid-argument' });
        expect((error as Error).message).toMatch(/malformed \(note 1/);
        expect((error as Error).message).not.toContain('secret');
      });

      it(
        'pushes names, then texts, and settles them with the server’s numbers',
        { timeout },
        async () => {
          const b = await brain();
          const server = new ModelSyncServer({ roles: ROLES, now: b.clock });
          await b.engine.index();
          b.tick();
          await b.engine.saveNote('memos/a.md', '# A\n\n[[b]]\n', { message: 'ingest a' });
          await b.engine.saveNote('memos/b.md', '# B\n');
          await b.engine.readNote('memos/a.md');
          const prepared = await b.engine.prepareSync();
          expectJsonSafe(prepared);
          expect(prepared.request.since).toBe(0);
          expect(prepared.request.ops.map((o) => o.op)).toEqual([
            'name',
            'name',
            'name',
            'name',
            'write',
            'write',
          ]);
          expect(prepared.ops.map((o) => o.seq)).toEqual([1, 2, 3, 4, 5, 6]);
          expect(prepared.request.events.every((e) => e.kind !== ('name' as never))).toBe(true);
          expect(await b.engine.prepareSync()).toEqual(prepared);
          expect((await b.engine.syncStatus()).pending).toMatchObject({ names: 4, notes: 2 });
          const outcome = await b.engine.applySync(prepared, await server.handle(prepared.request));
          expectJsonSafe(outcome);
          expect(outcome).toMatchObject({ more: false, conflicts: [], waiting: [] });
          expect(outcome.pushed).toMatchObject({ ops: 6, applied: 6 });
          expect(await b.engine.syncStatus()).toMatchObject({
            since: server.mutation,
            synced: 2,
            pending: { names: 0, notes: 0, events: 0, changes: 0 },
          });
          const names = await b.engine.names();
          expect(names.entries.every((e) => e.state === 'accepted' && e.mutation !== null)).toBe(
            true,
          );
          const next = await b.engine.prepareSync();
          expect(next.request).toMatchObject({ ops: [], events: [], changes: [] });
          // A rename is one name op; an edit is a write with its base.
          b.tick();
          const baseA = await b.stores.notes.getNote(await b.id('memos/a.md'));
          await b.engine.move('memos/b.md', 'memos/bee.md');
          await b.engine.saveNote('memos/a.md', '# A\n\n[[bee]] again\n');
          const third = await b.engine.prepareSync({ maxEvents: 1 });
          expect(third.request.ops.map((o) => o.op)).toEqual(['name', 'write']);
          expect(third.request.ops[1]).toMatchObject({ baseHash: baseA?.contentHash });
          const limited = await b.engine.prepareSync({ maxOps: 1 });
          expect(limited.more).toBe(true);
          expect(limited.request.ops).toHaveLength(1);
          await b.engine.resetSync();
          expect((await b.engine.syncStatus()).since).toBe(0);
        },
      );

      it(
        'keeps a stale write as a conflict copy, a new note that names its original',
        { timeout },
        async () => {
          const a = await brain(configWith(ROLES, 'phone'));
          const b = await brain(configWith(ROLES, 'laptop'));
          const server = new ModelSyncServer({ roles: ROLES, now: a.clock });
          const send = (r: unknown) => server.handle(r);
          for (const x of [a, b]) await x.engine.index();
          await a.engine.saveNote('memos/plan.md', '# Plan\n\nfirst\n');
          await runSync(a.engine, send);
          await runSync(b.engine, send);
          await a.engine.saveNote('memos/plan.md', '# Plan\n\nphone\n');
          await b.engine.saveNote('memos/plan.md', '# Plan\n\nlaptop\n');
          await runSync(a.engine, send);
          const result = await runSync(b.engine, send);
          const conflict = result.conflicts[0] as SyncConflict;
          expect(conflict).toMatchObject({
            status: 'conflict',
            path: 'memos/plan.md',
            conflictPath: `memos/plan.conflict-laptop-${localDate(b.clock())}.md`,
          });
          expect((await b.engine.readNote('memos/plan.md', { record: false })).text).toBe(
            '# Plan\n\nphone\n',
          );
          const copy = await b.engine.readNote(conflict.conflictPath as string, { record: false });
          expect(copy.text).toBe('# Plan\n\nlaptop\n');
          expect(await b.engine.conflictOriginals([copy.id])).toEqual({ [copy.id]: conflict.id });
          await runSync(a.engine, send);
          expect(
            (await a.engine.readNote(conflict.conflictPath as string, { record: false })).text,
          ).toBe('# Plan\n\nlaptop\n');
          expect(await a.engine.conflictOriginals([copy.id])).toEqual({ [copy.id]: conflict.id });
          // No edit was logged for taking the server's version or keeping the copy.
          const edits = (await b.entries()).filter((e) => e.kind === 'edit');
          expect(edits).toHaveLength(3);
        },
      );

      it(
        'rejects a rename to a taken name and puts the server’s name back',
        { timeout },
        async () => {
          const a = await brain(configWith(ROLES, 'phone'));
          const b = await brain(configWith(ROLES, 'laptop'));
          const server = new ModelSyncServer({ roles: ROLES, now: a.clock });
          const send = (r: unknown) => server.handle(r);
          for (const x of [a, b]) await x.engine.index();
          await a.engine.saveNote('memos/one.md', '# One\n');
          await a.engine.saveNote('memos/two.md', '# Two\n\n[[one]]\n');
          await runSync(a.engine, send);
          await runSync(b.engine, send);
          await a.engine.move('memos/one.md', 'memos/first.md');
          await b.engine.move('memos/two.md', 'memos/first.md');
          await runSync(a.engine, send);
          const result = await runSync(b.engine, send);
          expect(result.conflicts).toMatchObject([
            { status: 'rejected', reason: 'name-taken', path: 'memos/first.md' },
          ]);
          expect((await b.engine.noteTitles()).map((t) => t.path)).toEqual([
            'memos/first.md',
            'memos/two.md',
          ]);
          expect((await b.engine.readNote('memos/two.md', { record: false })).text).toBe(
            '# Two\n\n[[first]]\n',
          );
        },
      );

      /** Two replicas and a model server, both synced once after `setup` ran on the first. */
      const pair = async (setup: (a: Brain) => Promise<void>) => {
        const a = await brain(configWith(ROLES, 'phone'));
        const b = await brain(configWith(ROLES, 'laptop'));
        const server = new ModelSyncServer({ roles: ROLES, now: a.clock });
        const send = (r: unknown) => server.handle(r);
        for (const x of [a, b]) await x.engine.index();
        await setup(a);
        await runSync(a.engine, send);
        await runSync(b.engine, send);
        return { a, b, server, send };
      };

      it(
        'ends with one stored text when two replicas link the same new name (a merged target)',
        { timeout },
        async () => {
          const { a, b, server, send } = await pair(async () => {});
          await a.engine.saveNote('memos/alpha.md', '# alpha\n\n[[delta]] 1\n');
          await b.engine.saveNote('memos/alpha.md', '# alpha\n\n[[delta]] 2\n');
          for (let i = 0; i < 3; i++) {
            await runSync(a.engine, send);
            await runSync(b.engine, send);
          }
          // The server merged one replica's target into the other's; the
          // text that named the alias now names the survivor everywhere.
          const merged = server.table.aliases().filter((e) => e.object === 'note');
          expect(merged.length).toBe(1);
          const alias = (merged[0] as NameEntry).id;
          for (const x of [a, b]) {
            for (const e of await x.text.list()) {
              const stored = (await x.text.read(e.id)) as string;
              expect(stored).not.toContain(alias);
              expect(stored).toBe(server.texts.get(e.id)?.text);
            }
            expect((await x.engine.prepareSync()).request.ops).toEqual([]);
          }
        },
      );

      it('rejects a folder move that would put a folder inside itself', { timeout }, async () => {
        const { a, b, send } = await pair(async (x) => {
          await x.engine.saveNote('memos/p/one.md', '# One\n');
          await x.engine.saveNote('memos/q/two.md', '# Two\n');
        });
        await a.engine.move('memos/p', 'memos/q/p');
        await b.engine.move('memos/q', 'memos/p/q');
        await runSync(a.engine, send);
        const result = await runSync(b.engine, send);
        expect(result.conflicts).toMatchObject([
          { status: 'rejected', reason: 'cycle', path: 'memos/p/q' },
        ]);
        for (const x of [a, b]) {
          expect((await x.engine.noteTitles()).map((t) => t.path)).toEqual([
            'memos/q/p/one.md',
            'memos/q/two.md',
          ]);
        }
      });

      it('keeps a note whole when its delete is stale', { timeout }, async () => {
        const { a, b, send } = await pair(async (x) => {
          await x.engine.saveNote('memos/n.md', '# N\n\nv1\n');
        });
        await a.engine.saveNote('memos/n.md', '# N\n\nv2\n');
        await runSync(a.engine, send);
        await b.engine.deleteNote('memos/n.md');
        const result = await runSync(b.engine, send);
        // Name results are reported first, then text results.
        expect(result.conflicts.map((c) => [c.status, c.reason, c.conflictId])).toEqual([
          ['rejected', 'depends-on-rejected', null],
          ['conflict', null, null],
        ]);
        expect((await b.engine.readNote('memos/n.md', { record: false })).text).toBe('# N\n\nv2\n');
      });

      it(
        'rejects a second claim of one dangling target, keeping the text as a new note',
        { timeout },
        async () => {
          const { a, b, send } = await pair(async (x) => {
            await x.engine.saveNote('memos/x.md', '# X\n\nAn [[idea]].\n');
          });
          const target = await a.linkId('memos/x.md');
          await a.engine.saveNote('memos/idea.md', '# Idea\n\nmine\n');
          await b.engine.saveNote('memos/p/idea.md', '# Idea\n\ntheirs\n');
          await runSync(a.engine, send);
          const result = await runSync(b.engine, send);
          expect(result.conflicts.map((c) => [c.status, c.reason])).toEqual([
            ['rejected', 'claimed'],
            ['rejected', 'depends-on-rejected'],
          ]);
          const kept = result.conflicts[1] as SyncConflict;
          expect(kept.conflictPath).toMatch(/^memos\/p\/idea\.conflict-laptop-/);
          expect(
            (await b.engine.readNote(kept.conflictPath as string, { record: false })).text,
          ).toBe('# Idea\n\ntheirs\n');
          expect(await b.id('memos/idea.md')).toBe(target);
          await runSync(a.engine, send);
          expect((await a.engine.noteTitles()).map((t) => t.path)).toEqual(
            (await b.engine.noteTitles()).map((t) => t.path),
          );
        },
      );

      it('merges two folders made with one name on two replicas', { timeout }, async () => {
        const a = await brain(configWith(ROLES, 'phone'));
        const b = await brain(configWith(ROLES, 'laptop'));
        const server = new ModelSyncServer({ roles: ROLES, now: a.clock });
        const send = (r: unknown) => server.handle(r);
        for (const x of [a, b]) await x.engine.index();
        await a.engine.saveNote('memos/trips/rome.md', '# Rome\n');
        await b.engine.saveNote('memos/trips/oslo.md', '# Oslo\n');
        await runSync(a.engine, send);
        await runSync(b.engine, send);
        await runSync(a.engine, send);
        for (const x of [a, b]) {
          expect((await x.engine.folders()).map((f) => [f.path, f.notes])).toEqual([
            ['memos', 0],
            ['memos/trips', 2],
          ]);
        }
      });

      it('applies remote names and notes without logging events', { timeout }, async () => {
        const a = await brain();
        await a.engine.index();
        a.tick();
        await a.engine.saveNote('memos/garden.md', '# Garden\n\nTry [[Compost Tea]].\n', {
          message: 'ingest garden',
        });
        const names = (await a.engine.names()).entries.map((e, i) => ({
          mutation: i + 1,
          id: e.id,
          time: e.time,
          client: e.client,
          record: e.record,
        }));
        const id = await a.id('memos/garden.md');
        const stored = (await a.text.read(id)) as string;
        const events = (await a.stores.events.readAfter(0))
          .filter((e) => e.kind !== 'name')
          .map((e) => toSyncEvent(e as never));
        const changes = (await a.engine.log({ all: true })).map(toSyncChange);
        const b = await brain();
        b.setNow(T + 120);
        await b.engine.index();
        const first = await b.engine.applyRemote({
          names,
          notes: [{ id, hash: await hashOf(stored), text: stored }],
          events,
          changes,
        });
        expectJsonSafe(first);
        expect(first.written).toEqual([id]);
        expect(first.names.appended).toBe(names.length);
        expect(first.index.events).toEqual({ edit: 0, mention: 0 });
        expect((await b.entries()).length).toBe(events.length);
        expectScoresClose(await b.stores.scores.getAll(), await a.stores.scores.getAll());
        expect((await b.engine.readNote('memos/garden.md', { record: false })).text).toBe(
          '# Garden\n\nTry [[Compost Tea]].\n',
        );
        expect((await b.engine.status()).uncommitted).toEqual([]);
        const again = await b.engine.applyRemote({ names, events, changes });
        expect(again.events).toEqual({ appended: 0, duplicates: events.length });
        await expect(
          b.engine.applyRemote({ notes: [{ id, hash: 'f'.repeat(64), text: 'x' }] }),
        ).rejects.toBeInstanceOf(EngineError);
      });

      it(
        'never logs a crashed sync’s writes as local edits, but still logs real local edits',
        { timeout },
        async () => {
          const a = await brain();
          await a.engine.index();
          await a.engine.saveNote('memos/one.md', '# One\n');
          await a.engine.saveNote('memos/two.md', '# Two\n');
          const names = (await a.engine.names()).entries.map((e, i) => ({
            mutation: i + 1,
            id: e.id,
            time: e.time,
            client: e.client,
            record: e.record,
          }));
          const one = await a.id('memos/one.md');
          const two = await a.id('memos/two.md');
          const b = await brain();
          await b.engine.index();
          await b.engine.applyRemote({ names });
          b.tick();
          // A text store that crashes right after its second write.
          let writes = 0;
          const crashing: NoteTextStore = {
            list: () => b.text.list(),
            stat: (id) => b.text.stat(id),
            read: (id) => b.text.read(id),
            remove: (id) => b.text.remove(id),
            write: async (id, text, o) => {
              const entry = await b.text.write(id, text, o);
              if (++writes === 2) throw new Error('simulated crash');
              return entry;
            },
          };
          const crashed = createEngine({
            stores: b.stores,
            text: crashing,
            config: b.config,
            now: b.clock,
          });
          const t1 = '# One\n\nFrom elsewhere.\n';
          const t2 = '# Two\n\nAlso from elsewhere.\n';
          await expect(
            crashed.applyRemote({
              notes: [
                { id: one, hash: await hashOf(t1), text: t1 },
                { id: two, hash: await hashOf(t2), text: t2 },
              ],
            }),
          ).rejects.toThrow('simulated crash');
          b.tick();
          await b.text.write(two, '# Two\n\nMine now.\n', { mtime: b.tick(0) });
          const seq = await b.stores.events.lastSeq();
          const index = await b.engine.index();
          expect(index.events).toEqual({ edit: 1, mention: 0 });
          expect(
            (await b.stores.events.readAfter(seq)).map((e) => [
              e.kind,
              'item' in e ? e.item : null,
            ]),
          ).toEqual([['edit', two]]);
          expect(await readPendingRemote(b.stores.meta)).toEqual({});
          expect((await b.engine.index()).events).toEqual({ edit: 0, mention: 0 });
        },
      );

      it('reports the notes too large to sync, and pushes the rest', { timeout }, async () => {
        const b = await brain();
        const server = new ModelSyncServer({ roles: ROLES, now: b.clock });
        await b.engine.index();
        const small = await b.engine.saveNote('memos/small.md', '# Small\n');
        const big = `# Big\n\n${'pebble '.repeat(Math.ceil(SYNC_LIMITS.maxNoteBytes / 7) + 1)}\n`;
        const large = await b.engine.saveNote('memos/big.md', big);
        const result = await runSync(b.engine, (r) => server.handle(r));
        const bytes = new TextEncoder().encode(big).length;
        expect(result.tooLarge).toEqual([{ id: large.id, bytes }]);
        expect([...server.texts.keys()]).toEqual([small.id]);
        // Status names it with its size; it is not counted as waiting to be pushed.
        const status = await b.engine.syncStatus();
        expect(status.tooLarge).toEqual([{ id: large.id, path: 'memos/big.md', bytes }]);
        expect(status.pending.notes).toBe(0);
      });

      describe('a note whose text is not on this device', () => {
        /** Generated filler over the sync limit (invented, no words of any note). */
        const bigText = (word: string) =>
          `# Big\n\n${word} ${'pebble '.repeat(Math.ceil(SYNC_LIMITS.maxNoteBytes / 7) + 1)}\n`;
        /** Two replicas on one model server; `a` holds a note too large to sync. */
        const twoWithBigNote = async () => {
          const a = await brain(configWith(ROLES, 'phone'));
          const b = await brain(configWith(ROLES, 'laptop'));
          const server = new ModelSyncServer({ roles: ROLES, now: a.clock });
          const send = (r: unknown) => server.handle(r);
          for (const x of [a, b]) await x.engine.index();
          await a.engine.saveNote('memos/small.md', '# Small\n\nmarigold\n');
          const big = await a.engine.saveNote('memos/big.md', bigText('quartzite'));
          if (big.status !== 'saved') throw new Error('not saved');
          await runSync(a.engine, send);
          await runSync(b.engine, send);
          return { a, b, server, send, id: big.id };
        };

        it(
          'is never read as empty, and is never saved, restored or deleted there',
          { timeout },
          async () => {
            const { a, b, server, send, id } = await twoWithBigNote();
            // The server holds the name and no text.
            expect(server.table.path(id)).toBe('memos/big.md');
            expect(server.texts.has(id)).toBe(false);
            // Reading says so plainly, by path or by id.
            await expect(code(b.engine.readNote('memos/big.md'))).resolves.toBe('text-absent');
            await expect(code(b.engine.readNote(id))).resolves.toBe('text-absent');
            const error = await b.engine.readNote('memos/big.md').catch((e: unknown) => e);
            expect((error as EngineError).message).toMatch(/not on this device/);
            expect((error as EngineError).message).toMatch(/over 2 MB/);
            expect((error as EngineError).path).toBe('memos/big.md');
            // No version of a text this copy never had: save, restore, delete.
            for (const attempt of [
              () => b.engine.saveNote('memos/big.md', '# Big\n\nmine\n'),
              () => b.engine.saveNote('memos/big.md', '# Big\n\nmine\n', { baseHash: null }),
              () => b.engine.saveNote(id, '# Big\n'),
              () => b.engine.saveStored(id, '# Big\n'),
              () => b.engine.deleteNote('memos/big.md'),
            ]) {
              await expect(code(attempt())).resolves.toBe('text-absent');
            }
            // Nothing the other copy tried reaches the server.
            await runSync(b.engine, send);
            expect(server.texts.has(id)).toBe(false);
            expect(server.table.path(id)).toBe('memos/big.md');
            const status = await b.engine.status();
            expect(status.absent).toEqual([{ id, path: 'memos/big.md', file: false }]);
            expect(status.missing).toEqual([]);
            expect(status.uncommitted).toEqual([]);
            // The outline marks it; search and the activation lists leave it out.
            const tree = await b.engine.tree();
            const memos = tree.root.entries?.find((e) => e.kind === 'folder') as TreeFolder;
            expect(memos.entries?.find((e) => e.id === id)).toMatchObject({
              kind: 'note',
              path: 'memos/big.md',
              absent: true,
            });
            expect(memos.entries?.find((e) => e.id !== id && e.kind === 'note')).not.toHaveProperty(
              'absent',
            );
            expect((await b.engine.search('quartzite')).results).toEqual([]);
            for (const mode of ['hot', 'trending', 'neglected', 'all'] as const) {
              const listed = (await b.engine.list(mode)).results.map((r) => r.item);
              expect(listed, mode).not.toContain(id);
            }
            // Events about it still arrived: an event is an event.
            expect((await b.entries()).some((e) => e.item === id && e.kind === 'edit')).toBe(true);
            // The owner is told, and has nothing else waiting.
            const owner = await a.engine.syncStatus();
            expect(owner.tooLarge.map((t) => [t.id, t.path])).toEqual([[id, 'memos/big.md']]);
            expect(owner.pending.notes).toBe(0);
            expect((await a.engine.status()).absent).toEqual([]);
          },
        );

        it(
          'can be renamed there by name, and arrives whole once it is small enough',
          { timeout },
          async () => {
            const { a, b, send, id } = await twoWithBigNote();
            const moved = await b.engine.move('memos/big.md', 'memos/boulder.md');
            expect(moved.to).toBe('memos/boulder.md');
            await expect(code(b.engine.readNote('memos/boulder.md'))).resolves.toBe('text-absent');
            await runSync(b.engine, send);
            await runSync(a.engine, send);
            // The owner follows the rename and keeps its text.
            const mine = await a.engine.readNote('memos/boulder.md', { record: false });
            expect(mine.id).toBe(id);
            expect(mine.text).toContain('quartzite');
            // Split down to size, it syncs, and the other copy reads it.
            await a.engine.saveNote('memos/boulder.md', '# Boulder\n\nquartzite, now short\n');
            const result = await runSync(a.engine, send);
            expect(result.tooLarge).toEqual([]);
            await runSync(b.engine, send);
            expect((await b.engine.readNote('memos/boulder.md', { record: false })).text).toBe(
              '# Boulder\n\nquartzite, now short\n',
            );
            expect((await b.engine.status()).absent).toEqual([]);
            expect((await b.engine.search('quartzite')).results.map((r) => r.item)).toEqual([id]);
          },
        );

        it(
          'is listed as such by guide, and an absent instructions note says so',
          { timeout },
          async () => {
            const GUIDED = { ...ROLES, guide: ['AGENTS.md', 'preferences/', 'skills/'] };
            const a = await brain(configWith(GUIDED, 'phone'));
            const b = await brain(configWith(GUIDED, 'laptop'));
            const server = new ModelSyncServer({ roles: GUIDED, now: a.clock });
            const send = (r: unknown) => server.handle(r);
            for (const x of [a, b]) await x.engine.index();
            await a.engine.saveNote('AGENTS.md', bigText('basalt'));
            await a.engine.saveNote('preferences/big.md', bigText('granite'));
            await a.engine.saveNote('preferences/small.md', '# Small\n\nShort and kept.\n');
            await runSync(a.engine, send);
            await runSync(b.engine, send);
            const view = await b.engine.guide();
            expect(view.instructions).toMatchObject({
              path: 'AGENTS.md',
              text: null,
              absent: true,
              hash: null,
              recorded: false,
            });
            expect(view.preferences.map((p) => [p.path, p.description, p.absent])).toEqual([
              ['preferences/big.md', null, true],
              ['preferences/small.md', 'Short and kept.', undefined],
            ]);
            expect(await b.entries().then((e) => e.filter((x) => x.kind === 'read'))).toEqual([]);
            // The owner reads it whole.
            const mine = await a.engine.guide({ record: false });
            expect(mine.instructions?.text).toContain('basalt');
          },
        );

        it('is the same when a sync stopped between a name and its text', { timeout }, async () => {
          const a = await brain(configWith(ROLES, 'phone'));
          const b = await brain(configWith(ROLES, 'laptop'));
          const server = new ModelSyncServer({ roles: ROLES, now: a.clock });
          const send = (r: unknown) => server.handle(r);
          for (const x of [a, b]) await x.engine.index();
          const saved = await a.engine.saveNote('memos/fern.md', '# Fern\n\nfronds\n');
          if (saved.status !== 'saved') throw new Error('not saved');
          // Rounds of one op each, stopped before the round that sends the text.
          for (;;) {
            const prepared = await a.engine.prepareSync({ maxOps: 1 });
            if (prepared.request.ops.some((op) => op.op === 'write')) break;
            await a.engine.applySync(prepared, await server.handle(prepared.request));
          }
          expect(server.table.path(saved.id)).toBe('memos/fern.md');
          await runSync(b.engine, send);
          await expect(code(b.engine.readNote('memos/fern.md'))).resolves.toBe('text-absent');
          await expect(code(b.engine.saveNote('memos/fern.md', '# Fern\n'))).resolves.toBe(
            'text-absent',
          );
          expect((await b.engine.status()).absent.map((x) => x.id)).toEqual([saved.id]);
          // The copy that made it is missing nothing.
          expect((await a.engine.status()).absent).toEqual([]);
          await runSync(a.engine, send);
          await runSync(b.engine, send);
          expect((await b.engine.readNote('memos/fern.md', { record: false })).text).toBe(
            '# Fern\n\nfronds\n',
          );
          expect((await b.engine.status()).absent).toEqual([]);
        });

        it(
          'a working folder never takes a file at its path for its text, and keeps it as a conflict copy',
          { timeout },
          async () => {
            const { a, b, server, send, id } = await twoWithBigNote();
            const files = b.files;
            if (!files) return;
            // Not missing: it never had a file here, so new files are still picked up.
            await files.write('memos/new.md', '# New\n', { mtime: b.tick() });
            const index = await b.engine.index();
            expect(index.missing).toEqual([]);
            expect(index.adopted.map((x) => x.path)).toEqual(['memos/new.md']);
            // A file made at its path is not its text.
            await files.write('memos/big.md', '# Big\n\nwritten here\n', { mtime: b.tick() });
            await b.engine.index();
            await expect(code(b.engine.readNote('memos/big.md'))).resolves.toBe('text-absent');
            const status = await b.engine.status();
            expect(status.absent).toEqual([{ id, path: 'memos/big.md', file: true }]);
            expect(status.uncommitted.map((n) => n.path)).toEqual(['memos/new.md']);
            const committed = await b.engine.commit({ message: 'update all' });
            expect(committed.refused).toEqual([{ id, path: 'memos/big.md' }]);
            expect(committed.change?.notes).not.toContain(id);
            await expect(code(b.engine.commit({ paths: ['memos/big.md'] }))).resolves.toBe(
              'text-absent',
            );
            const prepared = await b.engine.prepareSync();
            expect(prepared.request.ops.some((op) => op.op !== 'name' && op.id === id)).toBe(false);
            await runSync(b.engine, send);
            expect(server.texts.has(id)).toBe(false);
            // The owner splits it: the text arrives, and the file made here is kept beside it.
            await a.engine.saveNote('memos/big.md', '# Big\n\nquartzite, short now\n');
            await runSync(a.engine, send);
            await runSync(b.engine, send);
            expect(await files.read('memos/big.md')).toBe('# Big\n\nquartzite, short now\n');
            const tree = await b.engine.tree();
            const copies = (tree.root.entries ?? [])
              .flatMap((e) => (e.kind === 'folder' ? (e.entries ?? []) : []))
              .filter((e) => e.kind === 'note' && /^big\.conflict-laptop-/.test(e.name));
            expect(copies).toHaveLength(1);
            const copy = copies[0] as { path: string };
            expect(await files.read(copy.path)).toBe('# Big\n\nwritten here\n');
            expect((await b.engine.status()).absent).toEqual([]);
            // The copy is an ordinary note, pushed like any other.
            await runSync(a.engine, send);
            expect((await a.engine.readNote(copy.path, { record: false })).text).toBe(
              '# Big\n\nwritten here\n',
            );
          },
        );
      });

      it(
        'does not overwrite a local change with a server version; the next push conflicts',
        { timeout },
        async () => {
          const a = await brain(configWith(ROLES, 'phone'));
          const b = await brain(configWith(ROLES, 'laptop'));
          const server = new ModelSyncServer({ roles: ROLES, now: a.clock });
          const send = (r: unknown) => server.handle(r);
          for (const x of [a, b]) await x.engine.index();
          const n = await a.engine.saveNote('memos/n.md', '# N\n\nv1\n');
          await runSync(a.engine, send);
          await runSync(b.engine, send);
          await a.engine.saveNote('memos/n.md', '# N\n\nremote v2\n');
          await runSync(a.engine, send);
          await b.engine.saveNote('memos/n.md', '# N\n\nlocal v2\n');
          const prepared = await b.engine.prepareSync();
          const empty = { ...prepared, ops: [], request: { ...prepared.request, ops: [] } };
          const outcome = await b.engine.applySync(empty, await server.handle(empty.request));
          expect(outcome.waiting).toEqual([n.id]);
          expect(outcome.more).toBe(true);
          expect((await b.engine.readNote('memos/n.md', { record: false })).text).toBe(
            '# N\n\nlocal v2\n',
          );
          const result = await runSync(b.engine, send);
          expect(result.conflicts.map((c) => c.status)).toEqual(['conflict']);
        },
      );

      it(
        'truncates an over-long change message when preparing a request',
        { timeout },
        async () => {
          const b = await brain();
          await b.engine.index();
          const long = `update ${'tomato '.repeat(4000)}😀 end`;
          await b.engine.saveNote('memos/long.md', '# Long\n', { message: long });
          const prepared = await b.engine.prepareSync();
          const sent = prepared.request.changes[0]?.message as string;
          expect(sent.length).toBeLessThanOrEqual(SYNC_LIMITS.maxMessageLength);
          expect(sent.endsWith('…')).toBe(true);
          expect((await b.engine.log())[0]?.message).toBe(long);
          expect(truncateChangeMessage({ message: null }).message).toBeNull();
        },
      );

      it(
        'a config change re-indexes without logging; a newly excluded note is not synced',
        { timeout },
        async () => {
          const a = await brain();
          const server = new ModelSyncServer({ roles: ROLES, now: a.clock });
          await a.engine.index();
          await a.engine.saveNote('memos/open.md', '# Open\n\nheron, see [[quiet]]\n');
          await a.engine.saveNote('memos/hidden/quiet.md', '# Quiet\n\nheron marsh\n');
          await runSync(a.engine, (r) => server.handle(r));
          await a.engine.readNote('memos/hidden/quiet.md');
          const before = await a.entries();
          const hidden = configWith({ ...ROLES, excluded: ['private/', 'memos/hidden/'] });
          expect(
            await reconcileConfig({ stores: a.stores, text: a.text, config: a.config }),
          ).toBeNull();
          await applyConfigChange({ stores: a.stores, text: a.text, from: a.config, to: hidden });
          const b = createEngine({ stores: a.stores, text: a.text, config: hidden, now: a.clock });
          expect(await a.entries()).toEqual(before);
          expect((await b.search('heron')).results.map((r) => r.path)).toEqual(['memos/open.md']);
          const next = await b.prepareSync();
          expect(next.request.ops).toEqual([]);
          expect(JSON.stringify(next.request)).not.toContain('quiet');
          expect((await b.syncStatus()).pending.notes).toBe(0);
          expect(
            await reconcileConfig({ stores: a.stores, text: a.text, config: a.config }),
          ).not.toBeNull();
          const c = createEngine({
            stores: a.stores,
            text: a.text,
            config: a.config,
            now: a.clock,
          });
          expect((await c.search('marsh')).results.map((r) => r.path)).toEqual([
            'memos/hidden/quiet.md',
          ]);
          expect((await c.prepareSync()).request.ops).toEqual([]);
        },
      );

      // `plain` and `reset` keep their arbitraries, so recorded seeds still
      // replay; `wide` adds empty folders, second names, notes too large to
      // sync (under a small limit) and resets anywhere, any number of times.
      for (const variant of ['plain', 'reset', 'wide'] as const) {
        const withReset = variant !== 'plain';
        const wide = variant === 'wide';
        /** The `wide` copies' sync limit for a note's stored form, in bytes. */
        const LIMIT = 512;
        it(
          variant === 'wide'
            ? 'property: two replicas end in step with empty folders, second names, notes too large to sync, and resets anywhere'
            : withReset
              ? 'property: two replicas end in step after a reset at a random point (the same server, or a new empty one)'
              : 'property: two replicas through the model server end with the same names, text and scores',
          { timeout: timeout * 6 },
          async () => {
            // A reset sends the names again only from a store that can make
            // them pending again (the optional `unsettleNames`). A store that
            // never syncs as a copy (pg-store: the server's own log) has none.
            const canReset = withReset && !!(await brain()).stores.events.unsettleNames;
            if (variant === 'reset' && !canReset) return;
            const pool = ['alpha', 'beta', 'gamma', 'delta'];
            const folders = ['memos', 'memos/p', 'memos/q'];
            const kinds = [
              'create',
              'create',
              'edit',
              'edit',
              'rename',
              'rename',
              'move',
              'folder',
              'folder',
              'delete',
              'sync',
              'read',
              ...(wide ? ['mkdir', 'link', 'big', 'shrink', 'reset', 'sync'] : []),
            ];
            const command = fc.record({
              who: fc.nat(1),
              kind: fc.constantFrom(...kinds),
              a: fc.nat(3),
              b: fc.nat(3),
            });
            const commands = fc.array(command, { minLength: 2, maxLength: wide ? 32 : 24 });
            // Without a reset the arbitrary is the commands alone, so recorded seeds still replay.
            const arb = withReset
              ? fc.tuple(commands, fc.nat(wide ? 31 : 23), fc.boolean(), fc.nat(1))
              : commands.map((c) => [c, -1, false, 0] as [typeof c, number, boolean, number]);
            await fc.assert(
              fc.asyncProperty(arb, async ([commands, resetAt, fresh, resetWho]) => {
                const limit = wide ? { maxSyncNoteBytes: LIMIT } : {};
                const replicas = [
                  await brain(configWith(ROLES, 'phone'), limit),
                  await brain(configWith(ROLES, 'laptop'), limit),
                ];
                let server = new ModelSyncServer({ roles: ROLES, now: () => T });
                const servers = [server];
                const send = (r: unknown) => server.handle(r);
                const reported = [0, 0];
                const sync = async (i: number) => {
                  const r = await runSync((replicas[i] as Brain).engine, send);
                  reported[i] = (reported[i] as number) + r.conflicts.length;
                };
                for (const x of replicas) await x.engine.index();
                const reset = async (toFresh: boolean, who: number) => {
                  if (!canReset) return;
                  if (toFresh) {
                    // The server is recreated empty: both copies start over with it.
                    server = new ModelSyncServer({ roles: ROLES, now: () => T });
                    servers.push(server);
                    for (const r of replicas) await r.engine.resetSync();
                  } else {
                    await (replicas[who] as Brain).engine.resetSync();
                  }
                };
                let step = 0;
                for (const [index, c] of commands.entries()) {
                  if (index === resetAt) await reset(fresh, resetWho);
                  const x = replicas[c.who] as Brain;
                  const seconds = 60 + step++;
                  for (const r of replicas) r.tick(seconds); // one clock for both
                  const notes = (await x.engine.noteTitles()).filter((t) => t.role === 'memo');
                  const pick = notes[c.a % Math.max(1, notes.length)];
                  const word = pool[c.b] as string;
                  try {
                    if (c.kind === 'create') {
                      await x.engine.saveNote(
                        `${folders[c.a % 3]}/${pool[c.a]}.md`,
                        `# ${pool[c.a]}\n\n[[${word}]] ${step}\n`,
                      );
                    } else if (c.kind === 'edit' && pick) {
                      const view = await x.engine.readNote(pick.id, { record: false });
                      await x.engine.saveNote(pick.id, `${view.text}more [[${word}]] ${step}\n`, {
                        baseHash: view.hash,
                      });
                    } else if (c.kind === 'rename' && pick) {
                      await x.engine.move(pick.id, `${markdown.dirName(pick.path)}/${word}.md`);
                    } else if (c.kind === 'move' && pick) {
                      await x.engine.move(
                        pick.id,
                        `${folders[c.b % 3]}/${markdown.baseName(pick.path)}`,
                      );
                    } else if (c.kind === 'folder') {
                      const fs = (await x.engine.folders()).filter((f) => f.path !== 'memos');
                      const f = fs[c.a % Math.max(1, fs.length)];
                      // Rename a folder, or move it into another (a cycle when it is its own).
                      const into = fs[c.b % Math.max(1, fs.length)];
                      const dest =
                        c.b < 2 || !into
                          ? `memos/${['p', 'q', 'r', 's'][c.b]}`
                          : `${into.path}/${['p', 'q'][c.a % 2]}`;
                      if (f) await x.engine.move(f.id, dest);
                    } else if (c.kind === 'delete' && pick) {
                      await x.engine.deleteNote(pick.id);
                    } else if (c.kind === 'read' && pick) {
                      await x.engine.readNote(pick.id);
                    } else if (c.kind === 'sync') {
                      await sync(c.who);
                    } else if (c.kind === 'mkdir') {
                      // An empty folder, which syncs by its name alone.
                      await x.engine.createFolder(folders[c.a % 3] as string, `${word}-box`);
                    } else if (c.kind === 'link' && pick) {
                      await x.engine.createLink(pick.id, `${folders[c.b % 3]}/${word} too.md`);
                    } else if (c.kind === 'big' && pick) {
                      // Past the copies' limit: the note stays on this copy only.
                      const view = await x.engine.readNote(pick.id, { record: false });
                      await x.engine.saveNote(
                        pick.id,
                        `${view.text}${'pebble '.repeat(LIMIT / 7 + 1)}${step}\n`,
                        { baseHash: view.hash },
                      );
                    } else if (c.kind === 'shrink' && pick) {
                      // Back under the limit (a note too large here syncs again).
                      const view = await x.engine.readNote(pick.id, { record: false });
                      await x.engine.saveNote(pick.id, `# ${word}\n\nshort ${step}\n`, {
                        baseHash: view.hash,
                      });
                    } else if (c.kind === 'reset') {
                      await reset(c.b % 2 === 0, c.who);
                    }
                  } catch (error) {
                    if (!(error instanceof EngineError)) throw error;
                  }
                }
                // Sync until nothing moves.
                for (let round = 0; round < 6; round++) {
                  await sync(0);
                  await sync(1);
                }
                const [p, q] = replicas as [Brain, Brain];
                const tableOf = async (x: Brain) =>
                  (await refreshNames(x.stores.events, x.stores.names)).table;
                const tp = await tableOf(p);
                const tq = await tableOf(q);
                expect(shapes(tp.entries())).toEqual(shapes(tq.entries()));
                expect(shapes(tp.aliases())).toEqual(shapes(tq.aliases()));
                const textsOf = async (x: Brain) => {
                  const out: Record<string, string> = {};
                  for (const e of await x.text.list())
                    out[e.id] = (await x.text.read(e.id)) as string;
                  return Object.fromEntries(
                    Object.entries(out).sort(([m], [n]) => (m < n ? -1 : 1)),
                  );
                };
                const onServer = Object.fromEntries(
                  [...server.texts].map(([id, t]) => [id, t.text]),
                );
                // A note too large to sync stays as it is on the copy that made it
                // so: every other text a copy holds is the server's, and the
                // server holds every text that can sync.
                const tooLarge = (text: string | undefined) =>
                  wide && text !== undefined && new TextEncoder().encode(text).length > LIMIT;
                const local = new Set<string>();
                for (const x of replicas) {
                  for (const [id, t] of Object.entries(await textsOf(x))) {
                    if (tooLarge(t)) local.add(id);
                  }
                }
                const syncable = async (x: Brain) =>
                  Object.fromEntries(
                    Object.entries(await textsOf(x)).filter(([id]) => !local.has(id)),
                  );
                for (const x of replicas) {
                  const mine = await textsOf(x);
                  for (const id of new Set([...Object.keys(mine), ...Object.keys(onServer)])) {
                    if (!tooLarge(mine[id])) {
                      expect(mine[id], `${x.config.clientId}: ${id}`).toBe(onServer[id]);
                    }
                  }
                }
                expect(await syncable(p)).toEqual(await syncable(q));
                expectScoresClose(await p.stores.scores.getAll(), await q.stores.scores.getAll());
                // What a person sees is the same everywhere (but for a note too
                // large to sync), and so is the activity.
                const visibleOf = async (x: Brain) => {
                  const out: Record<string, string> = {};
                  for (const e of await x.text.list()) {
                    if (local.has(e.id)) continue;
                    try {
                      out[e.id] = (await x.engine.readNote(e.id, { record: false })).text;
                    } catch (error) {
                      if (!(error instanceof EngineError)) throw error;
                    }
                  }
                  return out;
                };
                expect(await visibleOf(p)).toEqual(await visibleOf(q));
                expect((await p.engine.status()).activity).toEqual(
                  (await q.engine.status()).activity,
                );
                for (const x of replicas) {
                  // Nothing looks changed: no write would be sent.
                  expect((await x.engine.prepareSync()).request.ops).toEqual([]);
                  expect((await x.engine.syncStatus()).pending).toEqual({
                    names: 0,
                    notes: 0,
                    events: 0,
                    changes: 0,
                  });
                }
                // Every op the server did not apply was reported to the replica that sent it.
                for (const [i, client] of ['phone', 'laptop'].entries()) {
                  const failed = servers
                    .flatMap((v) => v.log)
                    .filter((l) => l.client === client)
                    .flatMap((l) => l.results)
                    .filter((r) => r.status === 'rejected' || r.status === 'conflict').length;
                  expect(reported[i]).toBe(failed);
                }
              }),
              replay,
            );
          },
        );
      }
    });

    describe.each(seeds)('replaying the synthetic brain (seed %i)', (seed) => {
      it(
        'ends with the brain’s notes and links, and rebuilds to the same scores',
        { timeout },
        async () => {
          const synthetic = generateBrain({ seed, steps: 40 });
          const b = await brain();
          await b.engine.index();
          for (const step of synthetic.steps) {
            b.setNow(step.time);
            for (const change of step.changes) {
              const path = change.type === 'rename' ? change.from : change.path;
              if (roleOf(path) === 'excluded') continue;
              try {
                if (change.type === 'write') {
                  await b.engine.saveNote(change.path, change.content, { message: step.message });
                } else if (change.type === 'rename') {
                  if (roleOf(change.to) === 'excluded') await b.engine.deleteNote(change.from);
                  else await b.engine.move(change.from, change.to, { message: step.message });
                } else {
                  await b.engine.deleteNote(change.path, { message: step.message });
                }
              } catch (error) {
                if (!(error instanceof EngineError) || error.code !== 'source-immutable')
                  throw error;
              }
            }
          }
          const final = filesAfter(synthetic.steps);
          const visible = [...final.keys()].filter((p) => roleOf(p) !== 'excluded').sort();
          expect((await b.engine.noteTitles()).map((t) => t.path)).toEqual(visible);
          expect((await b.engine.status()).uncommitted).toEqual([]);
          const scores = await b.stores.scores.getAll();
          await b.engine.index({ rebuild: true });
          expectScoresClose(await b.stores.scores.getAll(), scores);
          expect(JSON.stringify(await b.engine.exportLog())).not.toContain('private/');
        },
      );
    });
  });
}

/** Name-table entries without their seq (which differs between replicas), sorted by id. */
function shapes(entries: readonly NameEntry[]) {
  return entries
    .map((e) => ({
      id: e.id,
      object: e.object,
      parent: e.parent,
      name: e.name,
      target: e.target,
      into: e.into,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}
