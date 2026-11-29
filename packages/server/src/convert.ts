// Converting a version 1 brain on the server (PLAN.md section 4, "Migration"
// and "Upgrading"), once, the first time the brain is used after migration 6.
// It runs in a transaction of its own under the brain's lock, before the
// request that found it:
//
// 1. The repository is put back to the recorded commit (its tree is version
//    1: visible text by path).
// 2. pg-store's `convertBrainV1` converts the database (the log, change
//    records, note versions; the name entries take mutation numbers), given
//    the paths, texts and times of the working tree.
// 3. The tree is rewritten: every file is replaced by `<note id>.md` holding
//    the stored form, plus `names.json` and `v1-paths.json` (the path each
//    note had in the version 1 commits, so history can still read them).
// 4. One commit, authored by the server, takes one mutation number; every
//    note gets a version at it. `git_head` records it, and the transaction
//    commits.
//
// The database commit is the single commit point, as for every write: if the
// process dies after the git commit, the next request finds the brain still
// in format 1 and the repository ahead, sets the unrecorded commit aside
// (`BrainRepo.recover`) and converts again. A brain already in format 2 is
// left alone, so this is idempotent.

import { readdirSync, readFileSync, rmSync, lstatSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { indexing, markdown, storage, sync } from '@somememos/core';
import { advanceMutationSeq, convertBrainV1, createPgStores, logFormat } from '@somememos/pg-store';
import type { BrainRepo } from './git.js';
import { noteFile } from './git-text.js';
import { NAMES_FILE, namesFileOf, serializeNamesFile } from './names-file.js';
import { serverNames } from './server-names.js';
import type { TransactionPool } from './tx-pool.js';

/** The file that keeps, after a conversion, each note's path in the version 1 commits. */
export const V1_PATHS_FILE = 'v1-paths.json';

/** The author of the conversion commit. */
export const CONVERSION_AUTHOR = 'server';

/** The conversion commit's message. */
export const CONVERSION_MESSAGE =
  'convert to permanent ids: notes are stored as <id>.md, names in names.json';

/** `v1-paths.json`: note id → commit → the note's path in that version 1 commit. */
export interface V1PathsFile {
  readonly format: 1;
  readonly versions: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

interface V1Version {
  mutation: number;
  path: string;
  hash: string | null;
  renamed_to: string | null;
  commit: string;
}

/** The markdown files of a version 1 working tree: path → text and mtime. */
export function readV1Tree(root: string): Map<string, { text: string; mtime: number }> {
  const files = new Map<string, { text: string; mtime: number }>();
  const visit = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue; // .git and every dot folder or file
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full, rel);
      else if (entry.isFile() && sync.syncPathProblem(rel) === null) {
        const mtime = Math.floor(lstatSync(full).mtimeMs / 1000);
        files.set(rel, { text: readFileSync(full, 'utf8'), mtime });
      }
    }
  };
  visit(root, '');
  return files;
}

/**
 * The path each converted note had in each version 1 commit that made a
 * version of it, following renames back from where each path ends (the same
 * walk as pg-store's `mapNoteVersions`).
 */
export function v1PathsOf(
  rows: readonly V1Version[],
  idOf: (path: string) => string,
): Record<string, Record<string, string>> {
  const at = new Map<string, string>();
  const noteAt = (path: string): string => at.get(path) ?? idOf(path);
  const byMutation = new Map<number, V1Version[]>();
  for (const r of rows) {
    let list = byMutation.get(r.mutation);
    if (!list) byMutation.set(r.mutation, (list = []));
    list.push(r);
  }
  const out: Record<string, Record<string, string>> = {};
  for (const m of [...byMutation.keys()].sort((a, b) => b - a)) {
    const group = byMutation.get(m) as V1Version[];
    const moves = group.filter((r) => r.renamed_to !== null);
    for (const r of group) {
      if (r.renamed_to !== null || r.hash === null) continue;
      const note = noteAt(r.path);
      (out[note] ??= {})[r.commit] = r.path;
    }
    const before = moves.map((r) => [r.path, noteAt(r.renamed_to as string)] as const);
    for (const r of moves) at.delete(r.renamed_to as string);
    for (const [path, id] of before) at.set(path, id);
  }
  return out;
}

/**
 * Removes the converted notes' files from a working tree, then the folders
 * left empty. Anything else (a file no client could have sent: not
 * markdown, or at a path sync refuses) stays where it is, so the
 * conversion never drops a file from the head.
 */
function clearTree(root: string, converted: Iterable<string>): void {
  for (const path of converted) rmSync(join(root, path), { force: true });
  const prune = (dir: string): boolean => {
    let empty = true;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (dir === root && entry.name.startsWith('.')) {
        empty = false;
        continue;
      }
      if (entry.isDirectory() && prune(join(dir, entry.name))) {
        rmSync(join(dir, entry.name), { recursive: true, force: true });
      } else empty = false;
    }
    return empty;
  };
  prune(root);
}

export interface ConversionOutcome {
  /** The conversion commit. */
  readonly commit: string;
  /** Its mutation number. */
  readonly mutation: number;
  readonly report: storage.ConvertV1Report;
}

/**
 * Converts `brainId` if it is still in log format 1 (see the top of this
 * file), inside the transaction `tx` is running, with the brain's lock held
 * and the repository at `recorded`. Returns null when it was in format 2.
 */
export async function convertBrain(options: {
  readonly tx: TransactionPool;
  readonly brainId: string;
  readonly repo: BrainRepo;
  readonly roles: markdown.FolderRolesConfig;
  readonly now: number;
}): Promise<ConversionOutcome | null> {
  const { tx, brainId, repo, now } = options;
  const pool = tx.asPool();
  if ((await logFormat(pool, brainId)) !== 1) return null;

  const tree = readV1Tree(repo.dir);
  const classifier = markdown.createRoleClassifier(options.roles);
  const roleOf = (path: string) => classifier.classify(path)?.role ?? null;
  const excludedPaths = [...tree.keys()].filter((p) => roleOf(p) === 'excluded');
  const keepTarget = indexing.keepExcludedTargets(
    new indexing.ExcludedLinks(roleOf, excludedPaths),
  );
  const { rows: versions } = await tx.query(
    `SELECT mutation, path, hash, renamed_to, commit FROM note_versions_v1
     WHERE brain_id = $1 ORDER BY mutation, path`,
    [brainId],
  );
  const v1Rows = (versions as V1Version[]).map((r) => ({ ...r, mutation: Number(r.mutation) }));

  const result = await convertBrainV1(pool, brainId, {
    now,
    paths: [...tree.keys()],
    texts: new Map([...tree].map(([p, f]) => [p, f.text])),
    mtimes: new Map([...tree].map(([p, f]) => [p, f.mtime])),
    keepTarget,
  });
  if (!result.converted) return null;

  // The tree: notes by id in stored form, the names, and the old paths.
  clearTree(repo.dir, tree.keys());
  const written: { id: string; hash: string }[] = [];
  for (const [path, id] of Object.entries(result.ids)) {
    const stored = result.stored[id];
    if (stored === undefined) continue;
    const file = join(repo.dir, noteFile(id));
    writeFileSync(file, stored, 'utf8');
    const mtime = tree.get(path)?.mtime;
    if (mtime !== undefined) utimesSync(file, mtime, mtime);
    written.push({ id, hash: await storage.contentHash(stored) });
  }
  const stores = await createPgStores({ pool, brainId, now: () => now });
  const { table, entries } = await serverNames(stores.events);
  const lastName = entries.at(-1)?.mutation ?? 0;
  writeFileSync(join(repo.dir, NAMES_FILE), serializeNamesFile(namesFileOf(table, lastName)));
  const paths: V1PathsFile = {
    format: 1,
    versions: v1PathsOf(v1Rows, (path) => result.ids[path] ?? result.idOf(path)),
  };
  writeFileSync(join(repo.dir, V1_PATHS_FILE), `${JSON.stringify(paths)}\n`);

  await repo.stageAll();
  const commit = await repo.commit(
    { author: CONVERSION_AUTHOR, time: now, message: CONVERSION_MESSAGE },
    now,
  );
  const mutation = await advanceMutationSeq(pool, brainId, 1);
  if (written.length > 0) {
    await tx.query(
      `INSERT INTO note_versions (brain_id, mutation, note, hash, commit)
       SELECT $1, $2, u.n, u.h, $5 FROM unnest($3::text[], $4::text[]) AS u(n, h)
       ON CONFLICT DO NOTHING`,
      [brainId, mutation, written.map((w) => w.id), written.map((w) => w.hash), commit],
    );
  }
  await tx.query('UPDATE server_brains SET git_head = $2 WHERE brain_id = $1', [brainId, commit]);
  return { commit, mutation, report: result.report };
}
