// Engine benchmarks (milestone I follow-up): what a host feels when it opens a
// brain, saves, creates, renames and indexes, at a few brain sizes. Shared by
// the memory run in core, the node:sqlite run in @somememos/sqlite-store and
// the Postgres run in @somememos/pg-store; all are skipped unless
// SOMEMEMOS_BENCH is set (Postgres also needs SOMEMEMOS_TEST_DATABASE_URL):
//
//   SOMEMEMOS_BENCH=1 npx vitest run packages/core/src/engine/engine.bench.test.ts
//   SOMEMEMOS_BENCH=1 npx vitest run packages/sqlite-store/src/node/engine.bench.test.ts
//   SOMEMEMOS_BENCH=1 npx vitest run packages/pg-store/src/engine.bench.test.ts
//
// Set SOMEMEMOS_BENCH_SIZES (for example `1000,5000`) to choose the sizes.
// Every note, folder and word here is invented.
//
// Test-only: exported under the `source` condition as
// `@somememos/core/testing/bench`, never part of the built `dist`.

import { createRng } from '../testing/prng.js';
import { idGenerator, seededRandom, ROOT_FOLDER_ID } from '../names/ids.js';
import { createFolderRecord, createNoteRecord, type NameRecord } from '../names/records.js';
import { parseBrainConfig, type BrainConfig } from '../storage/config.js';
import { createMemoryFileStore, type NoteTextStore } from '../storage/content.js';
import { createMemoryStores } from '../storage/memory.js';
import { createWorkingFolder } from '../storage/working.js';
import { refreshNames } from '../storage/names.js';
import type { Awaitable, NameInput, NoteId, Stores } from '../storage/types.js';
import { createEngine } from './engine.js';
import type { Engine } from './types.js';

/** One host's brain: stores and a text store. */
export interface BenchHost {
  readonly stores: Stores;
  readonly text: NoteTextStore;
}

export interface BenchFactory {
  /** Fresh, empty stores and text. */
  create(now: () => number): Awaitable<BenchHost>;
  /** The same brain opened again (a new process, a reloaded tab); default: the same objects. */
  reopen?(host: BenchHost, now: () => number): Awaitable<BenchHost>;
  dispose?(host: BenchHost): Awaitable<void>;
}

export interface BenchRow {
  readonly name: string;
  readonly notes: number;
  /** Median milliseconds per operation (or the total, for one-shot benchmarks). */
  readonly ms: number;
  readonly runs: number;
}

const T0 = 1_800_000_000;

const WORDS = (
  'amber basil cedar delta ember fable garnet harbor iris juniper kestrel lantern meadow nectar ' +
  'orchid pebble quartz raven saffron thistle umber velvet willow yarrow zephyr anchor bramble ' +
  'cobalt dune estuary fennel glacier heron inlet jasper kelp lichen marrow nimbus otter prism'
).split(' ');

const ROLES = { memo: ['memos/'], dated: ['diary/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md'] };

export const benchConfig = (): BrainConfig =>
  parseBrainConfig({ clientId: 'bench-client', roles: ROLES });

interface Layout {
  /** Note id to path (`memos/...`), in creation order. */
  readonly paths: Map<NoteId, string>;
  /** The folder holding `bigFolderNotes` notes. */
  readonly bigFolder: string;
  readonly records: NameRecord[];
  readonly texts: Map<NoteId, string>;
}

/**
 * An invented brain of `n` notes: `memos/` with about 20 topic folders (some
 * nested) and one folder of `min(500, n/2)` notes; each note links four to
 * six others by id, and about one in ten links a dangling target.
 */
export function generateBenchBrain(n: number, seed = 1): Layout {
  const rng = createRng(seed);
  const newId = idGenerator(seededRandom(seed * 104729));
  const records: NameRecord[] = [];
  const folder = (parent: string, name: string): string => {
    const id = newId('folder');
    records.push(createFolderRecord(id, parent, name));
    return id;
  };
  const memos = folder(ROOT_FOLDER_ID, 'memos');
  const big = folder(memos, 'big');
  const topics: { id: string; path: string }[] = [];
  for (let i = 0; i < 16; i++) {
    const name = `area-${i}`;
    const id = folder(memos, name);
    topics.push({ id, path: `memos/${name}` });
    if (i % 4 === 0) {
      const sub = folder(id, `sub-${i}`);
      topics.push({ id: sub, path: `memos/${name}/sub-${i}` });
    }
  }
  const bigCount = Math.min(500, Math.floor(n / 2));
  const ids: NoteId[] = [];
  const paths = new Map<NoteId, string>();
  for (let i = 0; i < n; i++) {
    const id = newId('note');
    const name = `${rng.pick(WORDS)} ${rng.pick(WORDS)} ${i}`;
    const where =
      i < bigCount
        ? { id: big, path: 'memos/big' }
        : (rng.pick(topics) as { id: string; path: string });
    records.push(createNoteRecord(id, where.id, name));
    ids.push(id);
    paths.set(id, `${where.path}/${name}.md`);
  }
  const texts = new Map<NoteId, string>();
  let dangling = 0;
  for (const id of ids) {
    const lines = [`# ${paths.get(id)?.split('/').pop()?.slice(0, -3)}`, ''];
    for (let p = 0; p < 4; p++) {
      const words: string[] = [];
      for (let w = 0; w < 40; w++) words.push(rng.pick(WORDS));
      lines.push(words.join(' '), '');
    }
    lines.push('## Links', '');
    const links = rng.int(4, 6);
    for (let l = 0; l < links; l++) lines.push(`- [[id:${rng.pick(ids)}]]`);
    if (rng.chance(0.1)) {
      const d = newId('note');
      records.push(createNoteRecord(d, null, `someday topic ${dangling++}`));
      lines.push(`- [[id:${d}]]`);
    }
    texts.set(id, `${lines.join('\n')}\n`);
  }
  return { paths, bigFolder: 'memos/big', records, texts };
}

/** Writes `layout` into empty stores the fast way (records and stored text directly). */
export async function seedBench(host: BenchHost, layout: Layout, now: number): Promise<void> {
  const entries: NameInput[] = layout.records.map((record, i) => ({
    id: `bench-name-${i}`,
    kind: 'name',
    record,
    time: now,
    client: 'bench-client',
  }));
  await host.stores.events.append(entries, { now });
  for (const [id, text] of layout.texts) await host.text.write(id, text, { mtime: now - 3600 });
  await refreshNames(host.stores.events, host.stores.names);
}

const median = (xs: readonly number[]): number =>
  [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number;

const time = async (fn: () => Promise<unknown>): Promise<number> => {
  const t = performance.now();
  await fn();
  return performance.now() - t;
};

/** Runs every benchmark at size `n`. `log` receives each row as it is measured. */
export async function runEngineBench(
  factory: BenchFactory,
  n: number,
  log: (row: BenchRow) => void = () => {},
  options: { readonly repeats?: number } = {},
): Promise<BenchRow[]> {
  const repeats = options.repeats ?? 15;
  const rows: BenchRow[] = [];
  const row = (name: string, samples: number[]) => {
    const r = { name, notes: n, ms: Math.round(median(samples) * 10) / 10, runs: samples.length };
    rows.push(r);
    log(r);
  };
  let clock = T0;
  const now = () => clock;
  const layout = generateBenchBrain(n);
  let host = await factory.create(now);
  await seedBench(host, layout, clock);
  const config = benchConfig();
  const make = (h: BenchHost): Engine =>
    createEngine({
      stores: h.stores,
      text: h.text,
      config,
      now,
      newId: idGenerator(seededRandom(clock)),
    });
  let engine = make(host);

  // A full index pass: the baseline over the seeded brain, then a rebuild.
  row('index pass (baseline)', [await time(() => engine.index())]);
  clock += 60;
  row('index pass (rebuild)', [await time(() => engine.index({ rebuild: true }))]);

  const ids = [...layout.paths.keys()];
  const pick = (i: number) => ids[(i * 7919) % ids.length] as NoteId;

  // Open + first read: what a host does on start (refresh names, a pass, a read).
  const opens: number[] = [];
  for (let i = 0; i < Math.min(repeats, 5); i++) {
    clock += 60;
    opens.push(
      await time(async () => {
        host = factory.reopen ? await factory.reopen(host, now) : host;
        await refreshNames(host.stores.events, host.stores.names);
        engine = make(host);
        await engine.index();
        await engine.readNote(pick(i), { record: false });
      }),
    );
  }
  row('open + first read', opens);

  const saves: number[] = [];
  for (let i = 0; i < repeats; i++) {
    clock += 3700;
    const id = pick(i + 100);
    const view = await engine.readNote(id, { record: false });
    saves.push(
      await time(() =>
        engine.saveNote(id, `${view.text}\nedit ${i}\n`, { asOf: view.namesRevision }),
      ),
    );
  }
  row('save, no name change', saves);

  const reads: number[] = [];
  for (let i = 0; i < repeats; i++) {
    clock += 60;
    reads.push(await time(() => engine.readNote(pick(i + 300))));
  }
  row('read (records an event)', reads);

  const danglingSaves: number[] = [];
  for (let i = 0; i < repeats; i++) {
    clock += 3700;
    const id = pick(i + 200);
    const view = await engine.readNote(id, { record: false });
    danglingSaves.push(
      await time(() =>
        engine.saveNote(id, `${view.text}\nsee [[brand new idea ${i}]]\n`, {
          asOf: view.namesRevision,
        }),
      ),
    );
  }
  row('save creating a dangling target', danglingSaves);

  const creates: number[] = [];
  for (let i = 0; i < repeats; i++) {
    clock += 60;
    creates.push(
      await time(() =>
        engine.saveNote(`memos/area-1/created ${i}.md`, `# Created ${i}\n\n[[id:${pick(i)}]]\n`),
      ),
    );
  }
  row('create note', creates);

  const trees: number[] = [];
  for (let i = 0; i < repeats; i++) {
    clock += 60;
    trees.push(await time(() => engine.tree()));
  }
  row('tree (whole brain)', trees);

  const subtrees: number[] = [];
  for (let i = 0; i < repeats; i++) {
    clock += 60;
    subtrees.push(await time(() => engine.tree({ folder: 'memos', depth: 1 })));
  }
  row('tree (one folder, depth 1)', subtrees);

  const renames: number[] = [];
  for (let i = 0; i < repeats; i++) {
    clock += 60;
    const id = pick(i + 400);
    renames.push(await time(() => engine.move(id, `memos/area-2/renamed ${i}.md`)));
  }
  row('rename note', renames);

  clock += 60;
  row('rename folder of 500 notes', [
    await time(() => engine.move(layout.bigFolder, 'memos/huge')),
  ]);

  clock += 60;
  const before = performance.now();
  for (let i = 0; i < 100; i++) {
    clock += 1;
    await engine.saveNote(
      `memos/area-3/seq ${i}.md`,
      `# Seq ${i}\n\n[[id:${pick(i)}]] [[later ${i}]]\n`,
    );
  }
  row('100 sequential creates (total)', [performance.now() - before]);

  await factory.dispose?.(host);
  return rows;
}

/**
 * Adopting new files in a working folder (the CLI's local mode): a brain of
 * `n` notes as files, then `files` new files written beside them, then one
 * index pass, which adopts them all. Memory stores and files.
 */
export async function runAdoptionBench(n: number, files = 400): Promise<BenchRow> {
  const clock = T0;
  const now = () => clock;
  const stores = createMemoryStores({ now });
  const fileStore = createMemoryFileStore({ now });
  const text = createWorkingFolder({ files: fileStore, names: stores.names, meta: stores.meta });
  const engine = createEngine({
    stores,
    text,
    config: benchConfig(),
    now,
    newId: idGenerator(seededRandom(7)),
  });
  await engine.index();
  for (let i = 0; i < n; i++) {
    await fileStore.write(
      `memos/area-${i % 16}/old ${i}.md`,
      `# Old ${i}\n\n[[old ${(i * 7) % n}]]\n`,
    );
  }
  await engine.index();
  for (let i = 0; i < files; i++) {
    await fileStore.write(`memos/new/fresh ${i}.md`, `# Fresh ${i}\n\n[[old ${i % n}]]\n`);
  }
  const ms = await time(() => engine.index());
  return {
    name: `adopt ${files} new files (one pass)`,
    notes: n,
    ms: Math.round(ms * 10) / 10,
    runs: 1,
  };
}

/** The benchmark sizes from SOMEMEMOS_BENCH_SIZES, default 1000 and 5000. */
export function benchSizes(env: string | undefined): number[] {
  const sizes = (env ?? '1000,5000')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((x) => Number.isSafeInteger(x) && x > 0);
  return sizes.length > 0 ? sizes : [1000, 5000];
}

/** Rows as a markdown table, one column per size. */
export function benchTable(rows: readonly BenchRow[]): string {
  const sizes = [...new Set(rows.map((r) => r.notes))];
  const names = [...new Set(rows.map((r) => r.name))];
  const lines = [
    `| benchmark | ${sizes.map((s) => `${s} notes (ms)`).join(' | ')} |`,
    `|---|${sizes.map(() => '---:').join('|')}|`,
  ];
  for (const name of names) {
    const cells = sizes.map((s) => {
      const r = rows.find((x) => x.name === name && x.notes === s);
      return r ? String(r.ms) : '';
    });
    lines.push(`| ${name} | ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}
