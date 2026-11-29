// Renames, moves, deletes and links in remote mode: one change set each
// (`POST …/changes`, core's `sync.BatchRequest`), naming the object by its
// permanent id from the working folder's copy of the name table, with the
// names revision the folder is rendered at. Afterwards the folder takes the
// server's new names: the moved file (and every file linking to it) is
// respelled and moved, edited files included.

import { lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { type engine, markdown, type sync } from '@somememos/core';
import { CommandError } from '../brain/output.js';
import type { RemoteSession, Session } from '../brain/session.js';
import { syncNames } from './flow.js';
import { checkNotePath } from './workfolder.js';

/** What a remote move reports: `engine.MoveResult` without the index pass (the server's). */
export type RemoteMoveRecord = Omit<engine.MoveResult, 'index' | 'change'> & {
  readonly change: engine.ChangeRecord;
};

const REASONS: Readonly<Record<string, string>> = {
  'name-taken': 'that name is taken in that folder',
  cycle: 'a folder cannot move inside itself',
  claimed: 'that object is already placed',
  'source-immutable': 'sources are immutable once they exist',
  excluded: 'that path is excluded from somememos',
  'depends-on-rejected': 'an earlier change in the same request was refused',
};

function refusal(what: string, result: Extract<sync.BatchResult, { status: 'conflict' }>): never {
  const c = result.conflicts[0];
  if (c?.status === 'stale') {
    throw new CommandError(
      `${what}: the server's version changed meanwhile; read it again (somememos read), then try again`,
    );
  }
  const reason = c?.reason ?? 'rejected';
  throw new CommandError(`${what}: the server refused it: ${REASONS[reason] ?? reason}`);
}

/** The object at `path` in the folder's copy of the names, after bringing it up to date. */
async function objectAt(remote: RemoteSession, session: Session, path: string) {
  await syncNames(remote);
  const table = remote.folder.names().table;
  const id = table.lookup(path);
  const entry = id === undefined ? undefined : table.get(id);
  if (id === undefined || !entry) {
    throw new CommandError(`the server has nothing at ${session.displayPath(path)}`);
  }
  return { id, entry, table };
}

export async function remoteMove(
  session: Session,
  remote: RemoteSession,
  from: string,
  to: string,
  message: string | null,
): Promise<RemoteMoveRecord> {
  if (markdown.isMarkdownPath(to)) checkNotePath(to);
  const { id, entry } = await objectAt(remote, session, from);
  const manifest = remote.folder.read();
  const result = await remote.engine.changes({
    asOf: manifest.namesRevision,
    ...(message !== null ? { message } : {}),
    ops: [{ op: 'move', id, to }],
  });
  if (result.status === 'conflict') refusal(`not moved`, result);
  const respelled = await syncNames(remote, result.mutation);
  if (entry.object === 'folder') remote.engine.forgetBrainInfo(); // role patterns may follow it
  const table = remote.folder.names().table;
  const change = result.change;
  if (!change)
    throw new CommandError(`${session.displayPath(from)} is already at ${session.displayPath(to)}`);
  return {
    status: 'moved',
    id,
    object: entry.object,
    from,
    to: table.path(id) ?? to,
    namesRevision: result.mutation,
    rolePatterns: [],
    change,
    respelled: respelled && {
      from: respelled.from,
      to: respelled.to,
      rewritten: respelled.rewritten,
      moved: respelled.moved,
      kept: respelled.kept,
      blocked: respelled.blocked,
    },
  };
}

export async function remoteRemove(
  session: Session,
  remote: RemoteSession,
  path: string,
  message: string | null,
): Promise<{ status: 'deleted'; id: string; path: string; change: engine.ChangeRecord | null }> {
  const { id, entry } = await objectAt(remote, session, path);
  const opts = message !== null ? { message } : {};
  if (entry.object === 'link') {
    const r = await remote.engine.deleteLink(id, opts);
    removeLinkFile(remote, path);
    await syncNames(remote, r.namesRevision);
    return { status: 'deleted', id, path, change: r.change };
  }
  if (entry.object === 'folder') {
    const r = await remote.engine.deleteFolder(id, opts);
    await syncNames(remote);
    return { status: 'deleted', id: r.id, path: r.path, change: null };
  }
  const state = remote.folder.stateOf(path);
  if (state?.kind === 'edited') {
    throw new CommandError(
      `${session.displayPath(path)} has uncommitted edits; commit them (or restore the file) before you delete it`,
    );
  }
  let base = state && state.kind !== 'new' ? state.base : null;
  if (base === null || base === '') {
    base = (await remote.engine.readNote(id, { record: false })).hash;
  }
  const result = await remote.engine.changes({
    asOf: remote.folder.read().namesRevision,
    ...(message !== null ? { message } : {}),
    ops: [{ op: 'delete', id, baseHash: base }],
  });
  if (result.status === 'conflict') refusal('not deleted', result);
  remote.folder.remove(path);
  remote.folder.update((notes) => {
    delete notes[id];
  });
  await syncNames(remote, result.mutation);
  return { status: 'deleted', id, path, change: result.change };
}

/** Removes a symbolic link the working folder holds for a link (./flow.ts makes one when a note is read through a link). */
function removeLinkFile(remote: RemoteSession, path: string): void {
  const full = join(remote.folder.root, ...path.split('/'));
  try {
    if (lstatSync(full).isSymbolicLink()) rmSync(full);
  } catch {
    // nothing there
  }
}

/** Makes a link (`POST …/links`) or points one elsewhere (`POST …/links/retarget`), then takes the new names. */
export async function remoteLink(
  _session: Session,
  remote: RemoteSession,
  request:
    | { readonly note: string; readonly at: string; readonly message: string | null }
    | { readonly retarget: string; readonly note: string; readonly message: string | null },
): Promise<engine.LinkResult> {
  const opts = request.message !== null ? { message: request.message } : {};
  let result: engine.LinkResult;
  if ('retarget' in request) {
    result = await remote.engine.retargetLink(request.retarget, request.note, opts);
    removeLinkFile(remote, result.link.path);
  } else {
    checkNotePath(request.at);
    result = await remote.engine.createLink(request.note, request.at, opts);
  }
  await syncNames(remote, result.namesRevision);
  return result;
}
