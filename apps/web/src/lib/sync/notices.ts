// What a sync did that the person should know about, in plain words (PLAN.md
// section 4, "When two replicas disagree"): for each change the server did not
// apply, what happened, what was kept and what they can do. Pure, so it is
// unit tested; ../brain/sync-controller.ts calls it with core's
// `SyncConflict`s and the names as they are after the sync.

import type { engine } from '@somememos/core';
import type { SyncNotice } from './types.ts';

/** Paths after the sync, for wording: an object's path now, or null. */
export type PathNow = (id: string) => string | null;

const q = (path: string | null, fallback: string): string => (path ? `“${path}”` : fallback);

/** The notice for one conflict or refusal (`engine.SyncConflict`). */
export function noticeFor(c: engine.SyncConflict, pathNow: PathNow): SyncNotice {
  const now = pathNow(c.id);
  const was = c.path;
  const copy = c.conflictId ? (pathNow(c.conflictId) ?? c.conflictPath) : c.conflictPath;
  const folder = c.id.startsWith('f_');
  const thing = folder ? 'folder' : 'note';
  const base = { path: now ?? was, copyPath: copy, reason: c.reason ?? null } as const;

  if (c.status === 'conflict') {
    if (copy) {
      return {
        kind: 'conflict',
        ...base,
        message:
          `${q(now ?? was, 'A note')} was changed on another device too. The other device’s ` +
          `version is kept as the note, and this device’s version is kept beside it as ` +
          `${q(copy, 'a conflict copy')}, so nothing is lost. Compare them under Sync ` +
          `conflicts and keep one or both.`,
      };
    }
    return {
      kind: 'deleted',
      ...base,
      message:
        `${q(now ?? was, 'A note')} was deleted on this device but changed on another, so it ` +
        `was kept with the other device’s changes. Delete it again if you no longer want it.`,
    };
  }

  const reason = c.reason ?? '';
  const keptCopy = copy
    ? ` This device’s version is kept as ${q(copy, 'a separate note')}, so nothing is lost.`
    : '';
  switch (reason) {
    case 'name-taken':
      return {
        kind: 'rejected',
        ...base,
        message:
          `Renaming or moving ${q(was, `a ${thing}`)} on this device couldn’t be applied: ` +
          `another device gave something else that name in the same folder first. ` +
          (now
            ? `It keeps the name the server has, ${q(now, '')}. `
            : `It keeps the name the server has. `) +
          `Rename it again to a name that is free if you want to.`,
      };
    case 'cycle':
      return {
        kind: 'rejected',
        ...base,
        message:
          `Moving the folder ${q(was, 'a folder')} couldn’t be applied: with a move made on ` +
          `another device, it would have ended up inside itself. ` +
          (now ? `It stays at ${q(now, '')}.` : `It stays where the server has it.`),
      };
    case 'claimed':
      return {
        kind: 'rejected',
        ...base,
        message:
          `${q(was, `A ${thing}`)} was also created on another device at the same time, and ` +
          `the server kept that one.${keptCopy}`,
      };
    case 'source-immutable':
      return {
        kind: 'rejected',
        ...base,
        message:
          `${q(now ?? was, 'A source')} is a source, and sources can’t be changed once they ` +
          `exist, so the server kept its version.${keptCopy}`,
      };
    case 'excluded':
      return {
        kind: 'rejected',
        ...base,
        message:
          `${q(was, `A ${thing}`)} is in a folder this second brain excludes, so the change ` +
          `stays on this device and isn’t synced.${keptCopy}`,
      };
    case 'depends-on-rejected':
      return {
        kind: 'rejected',
        ...base,
        message:
          `A change to ${q(was ?? now, `a ${thing}`)} depended on another change that couldn’t ` +
          `be applied, so it wasn’t applied either. ` +
          (now ? `It is at ${q(now, '')} as the server has it.` : '') +
          keptCopy,
      };
    case 'invalid':
      // The server cannot store it where it is: a name no synced path can
      // carry (too long, a dot segment) or a folder with no role.
      return {
        kind: 'rejected',
        ...base,
        message:
          `The server couldn’t accept ${q(was ?? now, `a ${thing}`)}: its name or the folder it ` +
          `is in can’t be kept on the server (the name may be too long or have characters ` +
          `that aren’t allowed, or the folder may have no role in this second brain). ` +
          `Rename or move it, and it syncs at the next try.${keptCopy}`,
      };
    default:
      return {
        kind: 'rejected',
        ...base,
        message:
          `A change to ${q(was ?? now, `a ${thing}`)} couldn’t be applied by the server` +
          `${reason ? ` (${reason})` : ''}. It is kept as the server has it.${keptCopy}`,
      };
  }
}

/** A name op the server applied under another name than the one sent. */
export interface ServerRenamed {
  /** The note or folder. */
  readonly id: string;
  /** The name this device gave it (without `.md`). */
  readonly sent: string;
  /** The name the server gave it. */
  readonly applied: string;
}

/**
 * The name records in a sync round that the server applied under a name of
 * its own: a new note whose name another device took first gets a conflict
 * name (`<name>.conflict-<client>-<date>`, docs/server.md). Core settles
 * them silently, so the host reads them off the request and the response.
 */
export function serverRenames(
  request: { readonly ops: readonly unknown[] },
  results: readonly { readonly seq: number; readonly status: string; readonly name?: string }[],
): ServerRenamed[] {
  const bySeq = new Map(results.map((r) => [r.seq, r]));
  const out: ServerRenamed[] = [];
  for (const raw of request.ops) {
    const op = raw as {
      seq: number;
      op: string;
      record?: { id: string; op: string; name: string | null };
    };
    if (op.op !== 'name' || !op.record || op.record.name === null) continue;
    const r = bySeq.get(op.seq);
    if (r?.status !== 'applied' || typeof r.name !== 'string' || r.name === op.record.name) {
      continue;
    }
    out.push({ id: op.record.id, sent: op.record.name, applied: r.name });
  }
  return out;
}

/** The notice for a note the server named differently (`serverRenames`). */
export function renamedNotice(r: ServerRenamed, pathNow: PathNow): SyncNotice {
  const now = pathNow(r.id);
  const folder = r.id.startsWith('f_');
  const thing = folder ? 'folder' : 'note';
  const shown = folder ? r.sent : `${r.sent}.md`;
  return {
    kind: 'renamed',
    path: now,
    copyPath: null,
    reason: 'name-taken',
    message:
      `Another device gave a ${thing} the name “${shown}” first, so the ${thing} made on ` +
      `this device is kept under a different name, ${q(now, `“${r.applied}”`)}. Both are ` +
      `kept and nothing is lost. Rename it, or combine the two, if you want to.`,
  };
}

/** The notice after this copy started again from the server (an upgrade). */
export function restartedNotice(): SyncNotice {
  return {
    kind: 'restarted',
    path: null,
    copyPath: null,
    reason: null,
    message:
      'After the upgrade, this device’s copy of the second brain was downloaded again from the ' +
      'server. Nothing was waiting to be sent, so nothing was lost.',
  };
}
