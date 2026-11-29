// `somememos status`: what the brain holds, what is uncommitted, and the config in effect.

import type { engine, storage, timescore } from '@somememos/core';
import {
  GLOBAL_OPTIONS_HELP,
  brainOptions,
  emit,
  parseCommandArgs,
  plural,
  terminalField,
  unmatchedLines,
  warn,
  withSession,
} from '../brain/index.js';
import type { Brain, RemoteSession, Session } from '../brain/index.js';
import { EXIT_OK } from '../context.js';
import type { Context } from '../context.js';
import { type AuthMe, authMe, localDate, openClient } from '../remote/auth.js';
import type { RemoteClient } from '../remote/client.js';
import { cloneOrigin, readCloneRemote } from '../remote/config.js';
import { UntrustedFolderError } from '../remote/trust.js';
import type { FileState } from '../remote/workfolder.js';
import { syncNames } from '../remote/flow.js';
import { tooLargeLine } from './clone.js';
import { formatLocalTime } from './log.js';
import type { IndexSummary } from '../indexer/index.js';
import type { Command } from './types.js';

const usage = `Usage: somememos status

Show the brain's state: notes by role, sections, events by kind, name and
change records, dangling links, notes changed but not yet committed, how far
the event log is folded into scores, and the config in effect (weights,
half-lives, roles). Runs the index pass first, so the counts are current.

It also lists files that do not match their notes: a note whose file is
missing (renamed or deleted with another tool) and new files, with the
command that settles each (somememos mv, rm or commit; nothing is guessed),
and links (other names for a note) whose note was deleted.

A note whose name came through sync but whose text is not in this folder
(a note over 2 MB stays on the device that has it) is listed as not here,
never as missing; a file you make at its path is not taken as its text.
In a clone, notes too large to sync are listed with their sizes.

${GLOBAL_OPTIONS_HELP}

In remote mode (a working folder) the counts and config are the server's,
and it adds the working folder's state: files edited and not committed, new
files, files whose server version moved on since you read them ('somememos
read' them again), and files deleted locally (which deletes nothing). In a
clone it adds what the next 'somememos sync' would push.

Output: a few labelled lines. With --json: {root, clientId, notes: {total,
memo, dated, source, blog}, sections, dangling, events: {read, edit, mention,
name}, changes, uncommitted: [{id, path}], unknown, missing: [{id, path}],
absent: [{id, path, file}], brokenLinks: [{id, path, target}], names: {revision, working, pending},
fold: {cursor, lastSeq}, firstIndexedAt, config: {weights, alpha, halfLives,
burstWindow, roles, analyzer, changeOps}, index}.
Remote mode replaces root with {mode, server, brainId, workFolder} and adds
workingFolder: {edited, new, behind, missing}; a clone adds sync, with
tooLarge: [{id, path, bytes}].

Remote mode and a clone also say who the token is (GET /api/auth/me): on a
server with sign-in, the account's address, this client's name and when its
token expires; on a single-user server, just that. With --json: auth: {mode,
signedIn, account: {id, email, name} | null, client: {id, name, expiresAt} |
null}, or null when the server could not be asked (a clone offline).

Examples:
  somememos status
  somememos status --json
`;

export interface StatusRecord {
  root: string;
  clientId: string;
  notes: { total: number } & Record<storage.NoteRole, number>;
  sections: number;
  dangling: number;
  /** Log entries by kind, name records included. */
  events: Record<storage.LogKind, number>;
  /** Activity events only (reads, edits, mentions) and their total: what "no activity" means. */
  activity: Record<timescore.EventKind, number> & { total: number };
  changes: number;
  /** Notes changed and not committed, with their paths. */
  uncommitted: engine.NoteName[];
  /** Files no note names (picked up as new notes unless a note is missing at the same time). */
  unknown: readonly string[];
  /** Notes whose file is missing: renamed or deleted with another tool. */
  missing: readonly { readonly id: string; readonly path: string }[];
  /** Notes whose text is not on this device (`engine.NoteAbsence`). */
  absent: readonly engine.NoteAbsence[];
  /** Links (other names for notes) whose note is gone. */
  brokenLinks: { id: string; path: string; target: string }[];
  names: { revision: number; working: number | null; pending: number };
  fold: { cursor: number; lastSeq: number };
  firstIndexedAt: number | null;
  config: {
    weights: storage.BrainConfig['weights'];
    alpha: number;
    halfLives: storage.HalfLives;
    /** The burst rule's window, seconds. */
    burstWindow?: number;
    roles: storage.BrainConfig['roles'];
    analyzer: storage.BrainConfig['analyzer'];
    changeOps: readonly string[];
  };
  index: IndexSummary | null;
}

function duration(seconds: number): string {
  const days = seconds / 86_400;
  if (Number.isInteger(days)) return `${days}d`;
  if (days >= 1) return `${days.toFixed(1)}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

function formatStatus(r: StatusRecord, show: (path: string) => string = (p) => p): string[] {
  const roles = Object.entries(r.config.roles);
  const lines = [
    `brain: ${r.root}`,
    `notes: ${r.notes.total} (memo ${r.notes.memo}, dated ${r.notes.dated}, source ${r.notes.source}, blog ${r.notes.blog}); ${plural(r.sections, 'section')}; ${plural(r.dangling, 'dangling link target')}`,
    `events: ${r.activity.edit} edit, ${r.activity.mention} mention, ${r.activity.read} read; ${plural(r.events.name, 'name record')}; ${plural(r.changes, 'change record')}`,
    `folded: through ${r.fold.cursor} of ${r.fold.lastSeq}`,
  ];
  if (r.uncommitted.length === 0) lines.push('uncommitted: none');
  else {
    lines.push(
      `uncommitted: ${plural(r.uncommitted.length, 'changed note')} (somememos commit -m "<why>")`,
    );
    for (const n of r.uncommitted) lines.push(`  ${n.path === null ? n.id : show(n.path)}`);
  }
  if (r.missing.length > 0) lines.push(...unmatchedLines(r.missing, r.unknown, show));
  else if (r.unknown.length > 0) {
    lines.push(`new files: ${plural(r.unknown.length, 'file')} not yet notes`);
    for (const p of r.unknown) lines.push(`  ${show(p)}`);
  }
  // An older server reports no `absent`.
  if ((r.absent ?? []).length > 0) lines.push(...absentLines(r.absent, show));
  if (r.brokenLinks.length > 0) {
    lines.push(
      `broken links: ${plural(r.brokenLinks.length, 'link')} whose note is gone (somememos ln --retarget <link> <note>, or somememos rm <link>)`,
    );
    for (const l of r.brokenLinks) lines.push(`  ${show(l.path)}`);
  }
  const weights = Object.entries(r.config.weights)
    .map(([k, w]) => `${k} ${w}`)
    .join(', ');
  const halfLives = Object.entries(r.config.halfLives)
    .map(([k, s]) => `${k} ${duration(s)}`)
    .join(', ');
  lines.push(`weights: ${weights}; alpha ${r.config.alpha}`);
  const burst = r.config.burstWindow;
  const burstText =
    burst === undefined ? '' : `; burst window ${burst === 0 ? 'off' : duration(burst)}`;
  lines.push(`half-lives: ${halfLives}${burstText}`);
  lines.push(
    roles.length === 0
      ? 'roles: none declared (every note is a memo)'
      : `roles: ${roles.map(([role, patterns]) => `${role} ${(patterns ?? []).join(' ')}`).join('; ')}`,
  );
  return lines;
}

/**
 * Notes whose name came through sync and whose text did not: what they are,
 * and what a file made at one's path means.
 */
export function absentLines(
  absent: readonly engine.NoteAbsence[],
  show: (path: string) => string,
): string[] {
  const one = absent.length === 1;
  const lines = [
    `not here: ${plural(absent.length, 'note')} whose text is not on this device; ${one ? 'its' : 'their'} name${one ? '' : 's'} came through sync, ${one ? 'its' : 'their'} text did not (a note over 2 MB stays on the device that has it; otherwise sync again)`,
  ];
  for (const a of absent) {
    lines.push(
      `  ${show(a.path)}${a.file ? '  (a file is there; it is not taken as the note, and is kept as a conflict copy when the text arrives; move it to keep it as a note of its own)' : ''}`,
    );
  }
  return lines;
}

export const statusCommand: Command = {
  name: 'status',
  summary: 'Show counts, uncommitted changes and the config in effect',
  usage,
  async run(args, ctx) {
    const { globals } = parseCommandArgs(args, {});
    if (globals.help) {
      ctx.stdout(usage);
      return EXIT_OK;
    }
    return withSession(
      ctx,
      brainOptions(globals, { remind: false, reportUnmatched: false }),
      async (session) => {
        if (session.remote) return statusRemote(ctx, session.remote, session, globals.json);
        const brain = session.local as Brain;
        const status = await brain.engine.status();
        const broken = await brain.engine.brokenLinks();
        const record: StatusRecord = {
          root: brain.root,
          ...status,
          notes: { ...status.notes },
          events: { ...status.events },
          activity: { ...status.activity },
          fold: { ...status.fold },
          names: { ...status.names },
          config: { ...status.config },
          brokenLinks: broken.map((l) => ({ id: l.id, path: l.path, target: l.target })),
          index: brain.index,
        };
        const show = brain.displayPath;
        const remote = readCloneRemote(brain.root);
        if (remote) {
          const sync = await brain.engine.syncStatus();
          let auth: AuthRecord | null;
          try {
            const { client } = openClient(ctx, {
              server: remote.server,
              brainId: remote.brainId,
              clientId: brain.config.clientId,
              origin: cloneOrigin(brain.root, remote),
              timeoutMs: 5_000,
            });
            auth = await authRecord(client);
          } catch (error) {
            // No token here, or a copy not set up on this machine (nothing was
            // sent): status still shows what is here.
            if (error instanceof UntrustedFolderError) warn(ctx, error.message);
            auth = null;
          }
          const full: StatusRecord & { sync: object; auth: AuthRecord | null } = {
            ...record,
            sync: { server: remote.server, brainId: remote.brainId, ...sync },
            auth,
          };
          emit(ctx, globals.json, full, (r) => [
            ...formatStatus(r, show),
            `sync: brain ${remote.brainId} on ${remote.server}; ${
              sync.lastSyncAt === null
                ? 'never synced'
                : `last synced ${formatLocalTime(sync.lastSyncAt)}`
            }; to push: ${plural(sync.pending.notes, 'note')}, ${plural(sync.pending.names, 'name record')}, ${plural(sync.pending.events, 'event')}, ${plural(sync.pending.changes, 'change record')} (somememos sync)`,
            ...(sync.tooLarge.length > 0 ? [tooLargeLine(sync.tooLarge, show)] : []),
            authLine(r.auth),
          ]);
          return EXIT_OK;
        }
        emit(ctx, globals.json, record, (r) => formatStatus(r, show));
        return EXIT_OK;
      },
    );
  },
};

/** Who the token is, for status: `GET /api/auth/me`, or null when the server cannot be asked. */
export interface AuthRecord {
  mode: 'single' | 'accounts';
  signedIn: boolean;
  account: { id: string; email: string; name: string | null } | null;
  client: { id: string; name: string; expiresAt: number | null } | null;
}

async function authRecord(client: RemoteClient): Promise<AuthRecord | null> {
  let me: AuthMe;
  try {
    me = await authMe(client, 5_000);
  } catch {
    return null;
  }
  if (me.mode !== 'single' && me.mode !== 'accounts') return null;
  return {
    mode: me.mode,
    signedIn: me.signedIn,
    account: me.account
      ? { id: me.account.id, email: me.account.email, name: me.account.name ?? null }
      : null,
    client: me.client
      ? { id: me.client.id, name: me.client.name, expiresAt: me.client.expiresAt }
      : null,
  };
}

function authLine(auth: AuthRecord | null): string {
  if (auth === null) return 'account: unknown (the server could not be asked)';
  if (auth.mode === 'single')
    return 'account: none; the server is in single-user mode (one access token)';
  if (!auth.signedIn || !auth.account) {
    return "account: the server does not accept this token (expired or revoked); run somememos login again, and the brain's owner approves it";
  }
  const client = auth.client
    ? `; this client: "${terminalField(auth.client.name)}"${auth.client.expiresAt === null ? '' : `, its token expires on ${localDate(auth.client.expiresAt)} (the owner renews it on the Clients page)`}`
    : '';
  return `account: ${terminalField(auth.account.email)}${client}`;
}

function formatLines(
  head: string,
  paths: string[],
  show: (p: string) => string,
  hint = '',
): string[] {
  if (paths.length === 0) return [`${head}: none`];
  return [`${head}: ${plural(paths.length, 'note')}${hint}`, ...paths.map((p) => `  ${show(p)}`)];
}

async function statusRemote(
  ctx: Context,
  remote: RemoteSession,
  session: Session,
  json: boolean,
): Promise<number> {
  const status = await remote.engine.status();
  await syncNames(remote);
  const states: FileState[] = remote.folder.scan();
  const pending = new Set((await remote.uncommitted()).map((s) => s.path));
  const edited = states.filter((s) => s.kind === 'edited').map((s) => s.path);
  const created = states.filter((s) => s.kind === 'new' && pending.has(s.path)).map((s) => s.path);
  const missing = states.filter((s) => s.kind === 'missing').map((s) => s.path);
  // Which fetched notes moved on at the server (no read is logged).
  const tracked = states.filter((s) => s.kind === 'untouched' || s.kind === 'edited');
  const behind: string[] = [];
  const queue = [...tracked];
  const worker = async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      try {
        const note = await remote.engine.readNote(s.id, { record: false });
        if (note.hash !== s.base) behind.push(s.path);
      } catch {
        behind.push(s.path); // gone at the server
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, queue.length) }, worker));
  behind.sort();
  const { uncommitted: _serverUncommitted, ...rest } = status;
  const auth = await authRecord(remote.client);
  const record = {
    mode: 'remote' as const,
    server: remote.target.server,
    brainId: remote.target.brainId,
    workFolder: remote.folder.root,
    auth,
    ...rest,
    workingFolder: { edited, new: created, behind, missing },
  };
  const show = session.displayPath;
  emit(ctx, json, record, (r) => {
    const local = formatStatus({
      ...r,
      root: '',
      uncommitted: [],
      unknown: [],
      missing: [],
      brokenLinks: [],
      index: null,
    } as unknown as StatusRecord);
    return [
      `brain: ${r.brainId} on ${r.server} (remote)`,
      authLine(r.auth),
      `working folder: ${r.workFolder}`,
      ...local.slice(1, 4),
      ...formatLines('edited', edited, show, ' not committed (somememos commit -m "<why>")'),
      ...formatLines('new', created, show, ' not committed (somememos commit -m "<why>")'),
      ...formatLines(
        'behind',
        behind,
        show,
        ' changed on the server since you read them (somememos read <path>)',
      ),
      ...(missing.length > 0
        ? created.length > 0
          ? unmatchedLines(
              missing.map((path) => ({ path })),
              created,
              show,
            )
          : formatLines(
              'missing',
              missing,
              show,
              ' deleted here; nothing is deleted on the server (somememos rm <path> deletes)',
            )
        : []),
      ...local.slice(5),
    ];
  });
  return EXIT_OK;
}
