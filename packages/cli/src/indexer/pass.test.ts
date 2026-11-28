// The index pass on the CLI's real stack (SQLite files, the brain's folder as
// core's working folder), on small invented fixtures: the rules of
// IMPLEMENTATION.md tasks 1.7 to 1.10 as they read with permanent ids
// (PLAN.md section 4, "Identity"). All content here is made up.

import { readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { engine as E, indexing, type markdown, storage } from '@somememos/core';
import { expectScoresClose } from '@somememos/core/testing/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tempDir, writeNote, writeTestConfig } from '../brain/testing.js';
import { type BrainStores, openBrainStores } from '../store/index.js';
import { adoptInBulk } from '../brain/adopt.js';
import { createFsFileStore } from './fs-files.js';

const ROLES: markdown.FolderRolesConfig = {
  memo: ['memos/'],
  dated: ['diary/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md'],
  source: ['sources/'],
  excluded: ['private/'],
};

const T0 = 1_750_000_000;

let tmp: ReturnType<typeof tempDir>;
let dir: string;
let now: number;
let stores: BrainStores;
let config: storage.BrainConfig;
let working: storage.WorkingFolder;
let files: storage.FileStore;
let engine: E.Engine;

function openStores(
  roles: markdown.FolderRolesConfig = ROLES,
  extra: Record<string, unknown> = {},
) {
  config = writeTestConfig(dir, { roles, ...extra });
  stores = openBrainStores(dir, { now: () => now, analyzer: config.analyzer });
  files = createFsFileStore(dir);
  working = storage.createWorkingFolder({ files, names: stores.names, meta: stores.meta });
  engine = E.createEngine({ stores, text: working, config, now: () => now });
}

async function pass(options: { rebuild?: boolean; s?: storage.Stores; bulk?: boolean } = {}) {
  const e = options.s
    ? E.createEngine({ stores: options.s, text: working, config, now: () => now })
    : engine;
  // The CLI adopts many new files in one write before the pass (brain/adopt.ts).
  const bulk = options.bulk
    ? await adoptInBulk({ stores, working, files, config, now: () => now })
    : [];
  const s = await e.index(options.rebuild ? { rebuild: true } : {});
  return bulk.length > 0 ? { ...s, adopted: [...bulk, ...s.adopted] } : s;
}

/** The stores with `indexTransaction` counted: a pass that never calls it wrote nothing. */
function countTransactions(s: storage.Stores) {
  let calls = 0;
  const watched: storage.Stores = {
    ...s,
    indexTransaction<T>(fn: () => storage.Awaitable<T>): Promise<T> {
      calls++;
      return s.indexTransaction(fn);
    },
  };
  return { watched, calls: () => calls };
}

/** Write a file with mtime `now - 1` (so the event time is predictable). */
function write(path: string, content: string, mtime = now - 1): void {
  writeNote(dir, path, content, mtime);
}

/** The note id at a path now. */
async function idOf(path: string): Promise<string> {
  const id = (await storage.namesAt(stores.names)).lookupNote(path);
  if (id === undefined) throw new Error(`no note at ${path}`);
  return id;
}

/** An item as a test reads it: the note's path, or a dangling target's name. */
async function nameOf(id: string): Promise<string> {
  const table = await storage.namesAt(stores.names);
  return table.path(id) ?? table.get(id)?.name ?? id;
}

/** Events after `seq` (name entries left out), items by path or name. */
async function logAfter(seq: number) {
  const out: { kind: string; item: string; time: number }[] = [];
  for (const e of await stores.events.readAfter(seq)) {
    if (e.kind === 'name') continue;
    out.push({ kind: e.kind, item: await nameOf(e.item), time: e.time });
  }
  return out;
}

/** A note's outgoing links, by path or dangling name. */
async function linksFrom(path: string) {
  const out: { target: string; dangling: boolean }[] = [];
  for (const l of await stores.notes.linksFrom(await idOf(path))) {
    out.push({ target: await nameOf(l.target), dangling: l.dangling });
  }
  return out.sort((a, b) => (a.target < b.target ? -1 : 1));
}

async function uncommitted() {
  return Promise.all((await indexing.readUncommitted(stores.meta)).map(nameOf)).then((l) =>
    l.sort(),
  );
}

beforeEach(() => {
  tmp = tempDir();
  dir = tmp.dir;
  now = T0;
});

afterEach(() => {
  stores?.close();
  tmp.remove();
});

describe('baseline', () => {
  it('logs nothing on the first pass, and records the baseline', async () => {
    openStores();
    write('memos/a.md', '# A\n\nLinks [[b]] and [[nowhere]].\n');
    write('memos/b.md', '# B\n');
    const s = await pass();
    expect(s.baseline).toBe(true);
    expect(s.indexed).toBe(2);
    expect(s.events).toEqual({ edit: 0, mention: 0 });
    expect(s.changed).toEqual([]);
    expect(s.adopted.map((a) => a.path).sort()).toEqual(['memos/a.md', 'memos/b.md']);
    expect(await logAfter(0)).toEqual([]);
    expect(await stores.indexMeta.get(indexing.META_BASELINE)).toBe(String(T0));
    expect(await stores.meta.get('indexer.firstIndexedAt')).toBe(String(T0));
    expect(await uncommitted()).toEqual([]);
    expect(await linksFrom('memos/a.md')).toEqual([
      { target: 'memos/b.md', dangling: false },
      { target: 'nowhere', dangling: true },
    ]);
    // The file is as written: its links were never rewritten.
    expect(readFileSync(join(dir, 'memos/a.md'), 'utf8')).toBe(
      '# A\n\nLinks [[b]] and [[nowhere]].\n',
    );
  });

  it('a second pass with nothing changed does no writes', async () => {
    openStores();
    write('memos/a.md', '# A\n\n[[b]]\n');
    await pass();
    const spy = countTransactions(stores);
    const before = await stores.events.lastSeq();
    now += 100;
    const s = await pass({ s: spy.watched });
    expect(spy.calls()).toBe(0);
    expect(s.indexed).toBe(0);
    expect(s.events).toEqual({ edit: 0, mention: 0 });
    expect(await stores.events.lastSeq()).toBe(before);
  });

  it('a new brain indexed empty logs the first note written', async () => {
    openStores();
    await pass();
    write('memos/first.md', '# First\n');
    const s = await pass();
    expect(s.baseline).toBe(false);
    expect(s.adopted.map((a) => a.path)).toEqual(['memos/first.md']);
    expect(await logAfter(0)).toEqual([{ kind: 'edit', item: 'memos/first.md', time: now - 1 }]);
  });
});

describe('edits and mentions', () => {
  beforeEach(async () => {
    openStores();
    write('memos/a.md', '# A\n\nSee [[b]].\n');
    write('memos/b.md', '# B\n');
    write('sources/paper.md', '# Paper\n');
    write('diary/2025/06/2025-06-15.md', '# 2025-06-15\n');
    await pass();
    now += 1000;
  });

  it('an edit logs exactly one edit at the file mtime; the next pass logs nothing', async () => {
    const seq = await stores.events.lastSeq();
    write('memos/b.md', '# B\n\nMore text.\n', now - 30);
    const s = await pass();
    expect(s.events).toEqual({ edit: 1, mention: 0 });
    expect(await logAfter(seq)).toEqual([{ kind: 'edit', item: 'memos/b.md', time: now - 30 }]);
    const again = await pass();
    expect(again.events).toEqual({ edit: 0, mention: 0 });
    expect(await stores.events.lastSeq()).toBe(seq + 1);
  });

  it('dates an edit at most now', async () => {
    const seq = await stores.events.lastSeq();
    write('memos/b.md', '# B\n\nFrom the future.\n', now + 5000);
    await pass();
    expect(await logAfter(seq)).toEqual([{ kind: 'edit', item: 'memos/b.md', time: now }]);
  });

  it('a touch without a content change logs nothing but updates the mtime', async () => {
    utimesSync(join(dir, 'memos/b.md'), now - 5, now - 5);
    const s = await pass();
    expect(s.events.edit).toBe(0);
    expect((await stores.notes.getNote(await idOf('memos/b.md')))?.mtime).toBe(now - 5);
    // And the next pass does not even read it.
    const spy = countTransactions(stores);
    await pass({ s: spy.watched });
    expect(spy.calls()).toBe(0);
  });

  it('added links produce one mention each, once', async () => {
    const seq = await stores.events.lastSeq();
    write('memos/a.md', '# A\n\nSee [[b]], [[B|again]], [[new idea]] and [[new idea]].\n');
    await pass();
    expect(await logAfter(seq)).toEqual([
      { kind: 'edit', item: 'memos/a.md', time: now - 1 },
      { kind: 'mention', item: 'new idea', time: now - 1 },
    ]);
    now += 10;
    const seq2 = await stores.events.lastSeq();
    write('memos/a.md', '# A\n\nSee [[b]] and [[new idea]], reworded.\n');
    await pass();
    expect((await logAfter(seq2)).map((e) => e.kind)).toEqual(['edit']);
  });

  it('mentions only memos and dangling targets, never dated or source notes', async () => {
    const seq = await stores.events.lastSeq();
    write('memos/a.md', '# A\n\n[[b]] [[paper]] [[2025-06-15]] [[elsewhere]]\n');
    await pass();
    expect((await logAfter(seq)).filter((e) => e.kind === 'mention').map((e) => e.item)).toEqual([
      'elsewhere',
    ]);
  });

  it('a dated note is a source of mentions but logs no edit', async () => {
    const seq = await stores.events.lastSeq();
    write('diary/2025/06/2025-06-15.md', '# 2025-06-15\n\nWorked on [[b]].\n');
    const s = await pass();
    expect(s.events).toEqual({ edit: 0, mention: 1 });
    expect(await logAfter(seq)).toEqual([{ kind: 'mention', item: 'memos/b.md', time: now - 1 }]);
    expect(await uncommitted()).toEqual(['diary/2025/06/2025-06-15.md']);
  });

  it('a changed source is re-indexed with a warning and logs nothing', async () => {
    write('sources/paper.md', '# Paper\n\nAmended, with [[b]].\n');
    const s = await pass();
    expect(s.events).toEqual({ edit: 0, mention: 0 });
    expect(s.warnings).toEqual([expect.stringContaining('source changed: sources/paper.md')]);
    expect((await stores.terms.sectionsOf(await idOf('sources/paper.md')))[0]?.body).toContain(
      'Amended',
    );
  });

  it('a new memo is an edit with all its links added', async () => {
    const seq = await stores.events.lastSeq();
    write('memos/c.md', '# C\n\n[[a]] [[b]] [[c]] [[later]]\n');
    await pass();
    const log = await logAfter(seq);
    expect(log[0]).toEqual({ kind: 'edit', item: 'memos/c.md', time: now - 1 });
    expect(
      log
        .slice(1)
        .map((e) => e.item)
        .sort(),
    ).toEqual(['later', 'memos/a.md', 'memos/b.md']);
  });

  it('keeps section bodies as the visible markdown, for snippets', async () => {
    write('memos/b.md', '# B\n\n## Soil\n\nUse **compost** and [[a|the A note]].\n');
    await pass();
    const sections = await stores.terms.sectionsOf(await idOf('memos/b.md'));
    expect(sections.map((s) => s.heading)).toEqual([null, 'Soil']);
    expect(sections[1]?.body).toBe('Use **compost** and [[a|the A note]].');
    expect(sections[1]?.title).toBe('B');
  });

  it('tracks uncommitted notes across passes', async () => {
    write('memos/b.md', '# B\n\nOne.\n');
    await pass();
    now += 10;
    write('memos/a.md', '# A\n\nTwo.\n');
    await pass();
    expect(await uncommitted()).toEqual(['memos/a.md', 'memos/b.md']);
  });
});

describe('renames are never guessed; missing files and new files', () => {
  beforeEach(async () => {
    openStores();
    write('memos/old-name.md', '# Topic\n\nBody text.\n');
    write('memos/linker.md', '# Linker\n\n[[old-name]] and [[future topic]].\n');
    await pass();
    now += 1000;
    // Give the notes some history.
    write('memos/old-name.md', '# Topic\n\nBody text, edited.\n');
    write('memos/elsewhere.md', '# Elsewhere\n\nAlso [[future topic]].\n');
    await pass();
    now += 1000;
  });

  it('a file renamed with another tool is reported with the new file; nothing changes', async () => {
    const id = await idOf('memos/old-name.md');
    const seq = await stores.events.lastSeq();
    renameSync(join(dir, 'memos/old-name.md'), join(dir, 'memos/new-name.md'));
    const s = await pass();
    expect(s.missing).toEqual([{ id, path: 'memos/old-name.md' }]);
    expect(s.unknown).toEqual(['memos/new-name.md']);
    expect(s.adopted).toEqual([]);
    expect(await logAfter(seq)).toEqual([]);
    // The note keeps its index entry until the person says what happened.
    expect((await stores.notes.getNote(id))?.path).toBe('memos/old-name.md');

    // `mv` says it was a rename: the id, history and scores stay; links respell.
    const scoresBefore = await stores.scores.getItem(id);
    const moved = await engine.move('memos/old-name.md', 'memos/new-name.md');
    expect(moved).toMatchObject({ status: 'moved', id, object: 'note' });
    expect(await idOf('memos/new-name.md')).toBe(id);
    expect(await stores.scores.getItem(id)).toEqual(scoresBefore);
    expect(readFileSync(join(dir, 'memos/linker.md'), 'utf8')).toBe(
      '# Linker\n\n[[new-name]] and [[future topic]].\n',
    );
    const after = await pass();
    expect(after.missing).toEqual([]);
    expect(after.unknown).toEqual([]);
    expect(after.events).toEqual({ edit: 0, mention: 0 });
    // Respelling the linker was not an edit.
    expect(await uncommitted()).not.toContain('memos/linker.md');
  });

  it('a new file alone is a new note; a deleted file alone is reported until rm', async () => {
    write('memos/fresh.md', '# Fresh\n');
    const s = await pass();
    expect(s.adopted.map((a) => a.path)).toEqual(['memos/fresh.md']);
    const id = await idOf('memos/elsewhere.md');
    rmSync(join(dir, 'memos/elsewhere.md'));
    const gone = await pass();
    expect(gone.missing).toEqual([{ id, path: 'memos/elsewhere.md' }]);
    const deleted = await engine.deleteNote('memos/elsewhere.md');
    expect(deleted).toMatchObject({ status: 'deleted', id });
    const settled = await pass();
    expect(settled.missing).toEqual([]);
    // The id is kept; its scores stay.
    expect(await stores.scores.getItem(id)).toBeDefined();
  });

  it('a new note named like a dangling target takes its id and history', async () => {
    const seq = await stores.events.lastSeq();
    const dangling = (await engine.danglingLinks()).find((d) => d.name === 'future topic');
    expect(dangling).toBeDefined();
    const scores = await stores.scores.getItem(dangling?.id as string);
    write('memos/Future Topic.md', '# Future topic\n');
    await pass();
    expect(await idOf('memos/Future Topic.md')).toBe(dangling?.id);
    expect(await logAfter(seq)).toEqual([
      { kind: 'edit', item: 'memos/Future Topic.md', time: now - 1 },
    ]);
    expect((await stores.scores.getItem(dangling?.id as string))?.day?.mention).toBe(
      scores?.day?.mention,
    );
    expect(await linksFrom('memos/elsewhere.md')).toEqual([
      { target: 'memos/Future Topic.md', dangling: false },
    ]);
    expect(await stores.notes.danglingTargets()).toEqual([]);
  });

  it('a link stays resolved when a later note takes its name', async () => {
    write('memos/sub/linker2.md', '# L2\n\n[[old-name]]\n');
    await pass();
    const first = await idOf('memos/old-name.md');
    expect((await stores.notes.linksFrom(await idOf('memos/sub/linker2.md')))[0]?.target).toBe(
      first,
    );
    now += 10;
    write('memos/sub/old-name.md', '# Local topic\n');
    await pass();
    // Resolution happened once, when the text was saved: the link still finds the first note,
    // and the file is respelled so that it says so.
    expect((await stores.notes.linksFrom(await idOf('memos/sub/linker2.md')))[0]?.target).toBe(
      first,
    );
    expect(readFileSync(join(dir, 'memos/sub/linker2.md'), 'utf8')).toBe(
      '# L2\n\n[[memos/old-name]]\n',
    );
  });
});

describe('excluded folders and roles', () => {
  /** Every byte of both databases (with any WAL files), as latin1 text, after closing the stores. */
  function sidecarBytes(): string {
    stores.close();
    const side = join(dir, '.somememos');
    const files = readdirSync(side).filter((f) => f.includes('.sqlite'));
    expect(files).toEqual(expect.arrayContaining(['events.sqlite', 'index.sqlite']));
    return files.map((f) => readFileSync(join(side, f)).toString('latin1')).join('\n');
  }

  it('an excluded file leaves no trace in either database', async () => {
    openStores();
    write('private/zanzibar-quokka-plan.md', '# Zanzibar quokka plan\n\n[[memos/a]] marmalade\n');
    write('memos/a.md', '# A\n\nPublic text.\n');
    await pass();
    now += 100;
    write('private/zanzibar-quokka-plan.md', '# Zanzibar quokka plan\n\nEdited marmalade\n');
    write('memos/a.md', '# A\n\nPublic text, edited.\n');
    write('private/deeper/zanzibar-otter.md', '# Otter\n');
    const s = await pass();
    expect(s.scanned).toBe(1);
    expect(s.events.edit).toBe(1);
    const bytes = sidecarBytes();
    for (const word of ['zanzibar', 'Zanzibar', 'quokka', 'otter', 'marmalade', 'private/']) {
      expect(bytes.includes(word), word).toBe(false);
    }
  });

  it('keeps links into an excluded folder as typed, making no object', async () => {
    openStores();
    write('private/secret.md', '# S\n');
    write('memos/a.md', '# A\n');
    await pass();
    now += 100;
    write('memos/a.md', '# A\n\n[[secret]] [[private/secret]] [[private/not-there]] [[open]]\n');
    await pass();
    expect(await linksFrom('memos/a.md')).toEqual([{ target: 'open', dangling: true }]);
    expect((await logAfter(0)).map((e) => e.item)).toEqual(['memos/a.md', 'open']);
  });

  it('with no roles declared, every markdown file is a memo', async () => {
    openStores({});
    write('anything/x.md', '# X\n');
    write('top.md', '# Top\n');
    write('notes.txt', 'not markdown');
    await pass();
    expect((await stores.notes.listNotes()).map((n) => [n.path, n.role])).toEqual([
      ['anything/x.md', 'memo'],
      ['top.md', 'memo'],
    ]);
  });

  it('skips files no declared role matches, and dot folders', async () => {
    openStores();
    write('loose.md', '# Loose\n');
    write('.trash/old.md', '# Old\n');
    write('node_modules/pkg/readme.md', '# Pkg\n');
    write('memos/a.md', '# A\n');
    write('diary/2025/06/2025-06-31.md', '# impossible date\n');
    write('diary/2025/06/2025-06-30.md', '# fine\n');
    const s = await pass();
    expect(s.scanned).toBe(2);
    const notes = await stores.notes.listNotes();
    expect(notes.map((n) => [n.path, n.role, n.date])).toEqual([
      ['diary/2025/06/2025-06-30.md', 'dated', '2025-06-30'],
      ['memos/a.md', 'memo', null],
    ]);
  });
});

describe('rebuild', () => {
  it('reproduces the same scores and index, and logs nothing new', async () => {
    openStores();
    write('memos/a.md', '# A\n');
    await pass();
    for (let i = 0; i < 5; i++) {
      now += 3600;
      write('memos/a.md', `# A\n\nVersion ${i} with [[topic ${i}]].\n`);
      write(`memos/n${i}.md`, `# N${i}\n\n[[a]]\n`);
      await pass();
    }
    now += 3600;
    await engine.move('memos/n0.md', 'memos/renamed.md');
    write('memos/Topic 1.md', '# Topic one\n');
    await pass();
    const scores = await stores.scores.getAll();
    const notes = await stores.notes.listNotes();
    const sections = await stores.terms.statistics();
    const seq = await stores.events.lastSeq();
    now += 10;
    const s = await pass({ rebuild: true });
    expect(s.rebuilt).toBe(true);
    expect(s.baseline).toBe(false);
    expect(s.events).toEqual({ edit: 0, mention: 0 });
    expect(await stores.events.lastSeq()).toBe(seq);
    expectScoresClose(await stores.scores.getAll(), scores);
    expect(await stores.notes.listNotes()).toEqual(notes);
    expect(await stores.terms.statistics()).toEqual(sections);
    // And it leaves a baseline: the next pass with nothing changed is write-free.
    const spy = countTransactions(stores);
    await pass({ s: spy.watched });
    expect(spy.calls()).toBe(0);
  });

  it('still logs changes made since the last pass', async () => {
    openStores();
    write('memos/a.md', '# A\n');
    await pass();
    now += 100;
    write('memos/a.md', '# A\n\nChanged before the rebuild.\n');
    const s = await pass({ rebuild: true });
    expect(s.events.edit).toBe(1);
  });

  it('rebuilds automatically when the analyzer options change', async () => {
    openStores();
    write('memos/a.md', '# A\n\nRunning runners run.\n');
    await pass();
    stores.close();
    openStores(ROLES, { analyzer: { stem: false } });
    const s = await pass();
    expect(s.rebuilt).toBe(true);
    expect(s.warnings[0]).toContain('analyzer');
    expect(stores.terms.analyzer.stem).toBe(false);
    expect(s.events).toEqual({ edit: 0, mention: 0 });
  });

  it('a deleted index.sqlite is re-indexed as a baseline, with a warning', async () => {
    openStores();
    write('memos/a.md', '# A\n');
    await pass();
    stores.close();
    for (const f of readdirSync(join(dir, '.somememos'))) {
      if (f.startsWith('index.sqlite')) rmSync(join(dir, '.somememos', f));
    }
    openStores();
    writeFileSync(join(dir, 'memos/a.md'), '# A\n\nChanged.\n');
    const s = await pass();
    expect(s.baseline).toBe(true);
    expect(s.events.edit).toBe(0);
    expect(s.warnings[0]).toContain('not logged');
    // The names are original data: the note kept its id.
    expect(s.adopted).toEqual([]);
  });
});

describe('adopting many new files at once', () => {
  /** What a brain's names and links say, by path and name (no ids). */
  async function shape() {
    const table = await storage.namesAt(stores.names);
    const placed = table
      .notes()
      .map((n) => table.path(n.id) as string)
      .sort();
    const dangling = table
      .unplacedNotes()
      .map((n) => n.name)
      .sort();
    const links: Record<string, { target: string; dangling: boolean }[]> = {};
    for (const p of placed) if (!p.startsWith('private/')) links[p] = await linksFrom(p);
    return { placed, dangling, links, events: await logAfter(0) };
  }

  it('makes the same names, links and events as adopting one at a time', async () => {
    const write20 = () => {
      for (let i = 0; i < 20; i++) {
        write(
          `memos/topic-${i % 3}/note-${i}.md`,
          `# Note ${i}\n\n[[note-${(i * 7) % 20}]] [[idea ${i % 4}]] [[secret]]\n`,
        );
      }
      write('memos/idea 1.md', '# Idea one\n');
      write('private/secret.md', '# Secret\n');
    };
    openStores();
    await pass();
    now += 100;
    write20();
    const bulk = await pass({ bulk: true });
    expect(bulk.adopted).toHaveLength(21);
    const viaBulk = await shape();
    stores.close();
    tmp.remove();
    tmp = tempDir();
    dir = tmp.dir;
    now = T0;
    openStores();
    await pass();
    now += 100;
    write20();
    const one = await pass();
    expect(one.adopted).toHaveLength(21);
    expect(await shape()).toEqual(viaBulk);
    // No object is named after the excluded note.
    expect(viaBulk.dangling).not.toContain('secret');
  });

  it('leaves new files alone while a known file is missing', async () => {
    openStores();
    write('memos/a.md', '# A\n');
    await pass();
    rmSync(join(dir, 'memos/a.md'));
    for (let i = 0; i < 20; i++) write(`memos/n${i}.md`, `# N${i}\n`);
    const s = await pass({ bulk: true });
    expect(s.adopted).toEqual([]);
    expect(s.unknown).toHaveLength(20);
    expect(s.missing).toHaveLength(1);
  });
});

describe('performance', () => {
  it(
    'a pass with nothing changed is fast on a few hundred notes',
    { timeout: 60_000 },
    async () => {
      openStores();
      for (let i = 0; i < 400; i++) {
        const folder = i % 4 === 0 ? 'diary/2025/06' : `memos/topic-${i % 7}`;
        const name = i % 4 === 0 ? `2025-06-${String((i % 28) + 1).padStart(2, '0')}` : `note-${i}`;
        write(
          `${folder}/${name}.md`,
          `# Note ${i}\n\n## Part\n\nWords about item ${i}, see [[note-${(i * 7) % 400}]].\n`,
        );
      }
      const t0 = performance.now();
      await pass({ bulk: true });
      const baseline = Math.round(performance.now() - t0);
      const times: number[] = [];
      for (let i = 0; i < 5; i++) times.push((await pass()).ms);
      const best = Math.min(...times);
      console.log(
        `no-change pass over ${(await stores.notes.listNotes()).length} notes: ${times.join(', ')} ms (the first, adopting every file: ${baseline} ms)`,
      );
      expect(best).toBeLessThan(150);
    },
  );
});
