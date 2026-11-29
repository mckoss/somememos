// The working-folder flow in remote mode (PLAN.md section 6; section 7,
// "Sync protocol, version 2": the engine routes send and receive visible
// text with the names revision it was rendered at). `read` places a note in
// the folder and records its base (the stored form's hash); `commit` sends
// every edited or new file as one change set (`POST …/changes`), with each
// file's base and the names revision the folder is rendered at (`asOf`); a
// stale base refuses the whole set, and the server's version of each stale
// file is saved beside it as `<name>.server.md`. Whenever the server's
// names move on, the folder's copy of the name table is extended
// (`GET …/names?since=`) and every file is respelled.

import { existsSync, symlinkSync } from 'node:fs';
import { join, posix } from 'node:path';
import { engine, markdown, names, type storage, type sync } from '@somememos/core';
import type { RemoteSession } from '../brain/session.js';
import { existsAny } from '../indexer/index.js';
import { extendNamesCache, writeNamesCache } from './names.js';
import { type FileState, type FolderRespell, pendingFiles, serverCopyPath } from './workfolder.js';

/**
 * Brings the folder's names to at least `mutation` (the server's names
 * revision a response was rendered at; omitted: whatever the server has
 * now), and respells the files. Returns the respell, or null when nothing
 * changed.
 */
export async function syncNames(
  remote: RemoteSession,
  mutation?: number,
): Promise<FolderRespell | null> {
  const { folder } = remote;
  let cache = folder.names();
  if (mutation === undefined || cache.mutation < mutation) {
    const response = await remote.engine.namesSince(cache.mutation);
    const next = extendNamesCache(cache, response);
    if (next !== cache) {
      writeNamesCache(folder.root, next);
      cache = folder.names();
    }
  }
  const to = mutation === undefined ? cache.mutation : Math.min(mutation, cache.mutation);
  const manifest = folder.read();
  if (to <= manifest.namesRevision) return null;
  return folder.respell(to);
}

export interface FetchResult {
  /** What `read` prints: the server's text, or the local file when it was edited. */
  readonly text: string;
  /** The server's view, or null when the server has no such note (a new local file). */
  readonly note: engine.NoteView | null;
  /** Where the note's file is in the working folder. */
  readonly path: string;
  /** True when the working-folder file was written (fetched anew). */
  readonly wrote: boolean;
  /** One-line notices for stderr. */
  readonly notices: string[];
}

/**
 * Fetches `ref` (a path, or an id; logging a read unless `record` is false),
 * places it in the working folder unless the local file was edited, and
 * records its base.
 */
export async function fetchIntoFolder(
  remote: RemoteSession,
  ref: string,
  options: { readonly record?: boolean; readonly display?: (path: string) => string } = {},
): Promise<FetchResult> {
  const { folder } = remote;
  const show = options.display ?? ((p: string) => p);
  let note: engine.NoteView | null = null;
  try {
    note = await remote.engine.readNote(ref, options.record === false ? { record: false } : {});
  } catch (error) {
    const local = markdown.isMarkdownPath(ref) ? folder.stateOf(ref) : null;
    const localCopy = local && (local.kind === 'new' || local.kind === 'edited');
    if (!(engine.isEngineError(error) && error.code === 'not-found' && localCopy)) throw error;
    if (local.kind === 'edited') {
      folder.update((notes) => {
        delete notes[local.id];
      });
      return {
        text: local.text,
        note: null,
        path: ref,
        wrote: false,
        notices: [
          `the server no longer has ${show(ref)}; your copy is kept, and somememos commit adds it again`,
        ],
      };
    }
    return {
      text: local.text,
      note: null,
      path: ref,
      wrote: false,
      notices: [`${show(ref)} is not on the server yet; somememos commit adds it`],
    };
  }

  // The folder follows the server's names first (respelling and moving files).
  await syncNames(remote, note.namesRevision);
  const manifest = folder.read();
  const cache = folder.names();
  const path = note.notePath;
  // The text as it renders at the folder's names revision.
  let text = note.text;
  if (note.namesRevision !== manifest.namesRevision) {
    text = names.respell(
      text,
      cache.at(note.namesRevision),
      cache.at(manifest.namesRevision),
      note.id,
    ).text;
  }
  const notices: string[] = [];
  if (note.path !== note.notePath) {
    notices.push(
      `${show(note.path)} is another name (a link) for ${show(path)}: the file is ${show(path)}`,
    );
    linkInFolder(folder.root, note.path, path);
  }

  const at = folder.entryAt(path, manifest);
  const state: FileState | null = folder.stateOf(path, manifest);
  if (state?.kind === 'edited' || state?.kind === 'new') {
    if (note.hash === state.hash) {
      // The server has exactly this text: the local file is now untouched.
      const fp = folder.fingerprintOf(path);
      folder.update((notes) => {
        notes[note.id] = { path, base: note.hash, fingerprint: fp };
      });
      return { text: state.text, note, path, wrote: false, notices };
    }
    if (state.kind === 'new') {
      notices.push(
        `kept the local file at ${show(path)}, which was not fetched from the server and differs from its version`,
      );
    } else if (note.hash !== state.base) {
      notices.push(
        `the server has a newer version of ${show(path)} than the one you edited; somememos commit will save it beside yours to merge`,
      );
    }
    return { text: state.text, note, path, wrote: false, notices };
  }

  // Not here yet, untouched, or missing: (re)place the server's version.
  let wrote = false;
  let fp: string | null;
  if (state?.kind === 'untouched' && state.base === note.hash) {
    fp = folder.fingerprintOf(path);
  } else {
    fp = folder.writeText(path, text);
    wrote = true;
  }
  const hash = note.hash;
  folder.update((notes) => {
    if (at && at.id !== note.id) delete notes[at.id];
    notes[note.id] = { path, base: hash, fingerprint: fp };
  });
  return { text, note, path, wrote, notices };
}

/** Makes a relative symbolic link at `linkPath` to `notePath` in the folder, when nothing is there (best effort). */
function linkInFolder(root: string, linkPath: string, notePath: string): void {
  const full = join(root, ...linkPath.split('/'));
  if (existsAny(full)) return;
  try {
    symlinkSync(posix.relative(posix.dirname(linkPath), notePath), full);
  } catch {
    // No symbolic links here: the notice names the note's file.
  }
}

export interface CommitOutcome {
  readonly committed: boolean;
  readonly saved: {
    readonly id: storage.NoteId;
    readonly path: string;
    readonly hash: string;
    readonly created: boolean;
    readonly change: engine.ChangeRecord | null;
  }[];
  readonly unchanged: string[];
  /** Refused as stale: the server's version is at `serverCopy` (null when the server has none). */
  readonly conflicts: {
    readonly path: string;
    readonly serverCopy: string | null;
    readonly instruction: string;
  }[];
  /** Refused for another reason (excluded, no role, source-immutable, a name taken…). */
  readonly failed: { readonly path: string; readonly code: string; readonly message: string }[];
  /** New files never sent: they are in excluded folders. */
  readonly skipped: string[];
  /** Edited or new files left out by the path filters. */
  readonly remaining: string[];
  /**
   * Files sent in a change set that was refused because another file in it
   * conflicted: nothing of it landed; they are sent again by the next commit.
   */
  readonly heldBack: string[];
  /**
   * New files not sent because a note's file is missing at the same time (it
   * may have been renamed with another tool): name them to commit them.
   */
  readonly undecided: { readonly missing: string[]; readonly unknown: string[] };
}

/**
 * Sends every edited or new file covered by `filters` (brain paths or
 * folders; none means all) with its base hash and `message`, as one change
 * set. A new file is held back while a note's file is missing, unless a
 * filter names it (PLAN.md section 4: renames are never inferred).
 */
export async function commitFolder(
  remote: RemoteSession,
  options: {
    readonly message: string | null;
    readonly filters: readonly string[];
    readonly display?: (path: string) => string;
  },
): Promise<CommitOutcome> {
  const { folder } = remote;
  const show = options.display ?? ((p: string) => p);
  await syncNames(remote);
  const classifier = markdown.createRoleClassifier((await remote.engine.brainConfig()).roles);
  const manifest = folder.read();
  const states = folder.scan(manifest);
  const missing = states.filter((s) => s.kind === 'missing').map((s) => s.path);
  const named = (p: string) => options.filters.some((f) => f !== '' && engine.pathCovers(f, p));
  const covered = (p: string) =>
    options.filters.length === 0 || options.filters.some((f) => engine.pathCovers(f, p));
  const all = pendingFiles(states);
  const undecidedNew =
    missing.length === 0
      ? []
      : all.filter((s) => s.kind === 'new' && !named(s.path)).map((s) => s.path);
  const chosen = all.filter((s) => covered(s.path) && !undecidedNew.includes(s.path));
  const remaining = all
    .filter((s) => !covered(s.path) && !undecidedNew.includes(s.path))
    .map((s) => s.path);

  const saved: CommitOutcome['saved'][number][] = [];
  const unchanged: string[] = [];
  const conflicts: CommitOutcome['conflicts'][number][] = [];
  const failed: CommitOutcome['failed'][number][] = [];
  const skipped: string[] = [];

  // --- Which files go into the change set, each with its base.
  const sending: { file: (typeof chosen)[number]; base: string | null }[] = [];
  for (const file of chosen) {
    const role = classifier.classify(file.path)?.role;
    if (role === 'excluded') {
      skipped.push(file.path);
      continue;
    }
    if (role === undefined) {
      failed.push({
        path: file.path,
        code: 'not-found',
        message: "that path has no role in this brain's config",
      });
      continue;
    }
    let base: string | null = file.kind === 'edited' ? file.base : null;
    if (file.kind === 'edited' && file.conflict !== undefined) {
      const copy = serverCopyPath(file.path);
      if (existsSync(folder.file(copy))) {
        conflicts.push({
          path: file.path,
          serverCopy: copy,
          instruction: `${show(file.path)}: not committed: merge ${show(copy)} into it, delete ${show(copy)}, then commit again`,
        });
        continue;
      }
      base = file.conflict === '' ? null : file.conflict;
    }
    if (base === '') base = null;
    if (role === 'source' && base !== null) {
      failed.push({
        path: file.path,
        code: 'source-immutable',
        message: `${file.path} is a source; sources are immutable once they exist`,
      });
      continue;
    }
    sending.push({ file, base });
  }

  // --- One change set: all of it lands, as one change record, or none.
  const heldBack: string[] = [];
  let mutation: number | null = null;
  if (sending.length > 0) {
    const ops: sync.BatchOp[] = sending.map(({ file, base }) =>
      file.kind === 'edited'
        ? { op: 'write' as const, id: file.id, text: file.text, baseHash: base }
        : { op: 'write' as const, path: file.path, text: file.text, baseHash: base },
    );
    let result: sync.BatchResult;
    try {
      result = await remote.engine.changes({
        asOf: manifest.namesRevision,
        ...(options.message !== null ? { message: options.message } : {}),
        ops,
      });
    } catch (error) {
      if (!engine.isEngineError(error)) throw error;
      const refused = error as engine.EngineError;
      // Refused as a whole (a role changed on the server meanwhile): nothing landed.
      for (const { file } of sending) {
        if (refused.path === null || refused.path === file.path) {
          failed.push({ path: file.path, code: refused.code, message: refused.message });
        } else heldBack.push(file.path);
      }
      result = { status: 'conflict', conflicts: [] };
    }
    if (result.status === 'conflict') {
      const byIndex = new Map(result.conflicts.map((c) => [c.index, c]));
      sending.forEach(({ file }, index) => {
        const c = byIndex.get(index);
        if (!c) {
          if (!failed.some((f) => f.path === file.path)) heldBack.push(file.path);
          return;
        }
        const id = file.kind === 'edited' ? file.id : (c.id ?? file.id);
        if (c.status === 'rejected') {
          failed.push({
            path: file.path,
            code: c.reason ?? 'rejected',
            message: `the server refused it (${c.reason ?? 'rejected'})`,
          });
          return;
        }
        if (c.currentHash !== null && c.currentHash === file.hash && id !== null) {
          // The server has exactly this text already.
          const fp = folder.fingerprintOf(file.path);
          unchanged.push(file.path);
          folder.update((notes) => {
            notes[id] = { path: file.path, base: file.hash, fingerprint: fp };
          });
          return;
        }
        if (c.currentText === null || c.currentHash === null) {
          if (file.kind === 'edited') {
            folder.update((notes) => {
              delete notes[file.id];
            });
          }
          conflicts.push({
            path: file.path,
            serverCopy: null,
            instruction: `${show(file.path)}: not committed: the server no longer has this note (deleted meanwhile); your copy is kept, and committing again adds it back as a new note`,
          });
          return;
        }
        const copy = serverCopyPath(file.path);
        folder.writeText(copy, c.currentText);
        const current = c.currentHash;
        if (id !== null) {
          folder.update((notes) => {
            notes[id] = {
              path: file.path,
              base: file.kind === 'edited' ? file.base : '',
              fingerprint: null,
              conflict: current,
            };
          });
        }
        conflicts.push({
          path: file.path,
          serverCopy: copy,
          instruction: `${show(file.path)}: not committed: the server has a newer version, saved as ${show(copy)}; merge it into ${show(file.path)}, delete ${show(copy)}, then commit again`,
        });
      });
    } else {
      mutation = result.mutation;
      sending.forEach(({ file }, index) => {
        const r = result.results[index];
        if (!r) return;
        const fp = folder.fingerprintOf(file.path);
        const hash = r.hash ?? file.hash;
        folder.update((notes) => {
          if (file.kind === 'edited' && file.id !== r.id) delete notes[file.id];
          notes[r.id] = { path: file.path, base: hash, fingerprint: fp };
        });
        if (r.status === 'unchanged') unchanged.push(file.path);
        else
          saved.push({
            id: r.id,
            path: r.path ?? file.path,
            hash,
            created: file.kind === 'new' || (file.kind === 'edited' && file.base === ''),
            change: result.change,
          });
      });
    }
  }
  // New notes (and the dangling targets they name) added name records.
  if (mutation !== null) await syncNames(remote, mutation);

  return {
    committed: saved.length > 0,
    saved,
    unchanged,
    conflicts,
    failed,
    skipped,
    remaining,
    heldBack,
    undecided: { missing: undecidedNew.length > 0 ? missing : [], unknown: undecidedNew },
  };
}

/**
 * After a change made on the server (a restore), places the server's current
 * version in the folder unless the local file was edited. Logs no read.
 * Returns a notice, or null.
 */
export async function refreshFromServer(
  remote: RemoteSession,
  path: string,
  display: (path: string) => string,
): Promise<string | null> {
  const state = remote.folder.stateOf(path);
  if (state?.kind === 'edited' || state?.kind === 'new') {
    return `kept your edited ${display(path)}; the server's version changed (somememos read it after committing or reverting your edits)`;
  }
  const result = await fetchIntoFolder(remote, path, { record: false, display });
  return result.notices[0] ?? null;
}
