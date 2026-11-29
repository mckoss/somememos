// `somememos clone <server-url> <brain-id> [dir]` and `somememos sync`: an
// offline copy of a brain on a server (PLAN.md section 7, "Offline copies"
// and "Sync protocol"). The copy is an ordinary local-mode brain; its server
// is remembered in `.somememos/remote.json` (core's config.json rejects
// unknown keys, so it stays core's shape), and `sync` runs core's `runSync`
// against `POST …/sync` (protocol 2: an op queue of name records, writes and
// deletes by note id, in stored form): it pushes local name records, edits,
// events and change records, and pulls what changed. Names that arrive
// respell the copy's files. Conflicts keep both versions.

import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { engine, storage, sync as coreSync } from '@somememos/core';
import {
  type Brain,
  CommandError,
  META_V1_CLONE,
  GLOBAL_OPTIONS_HELP,
  brainOptions,
  emit,
  parseCommandArgs,
  plural,
  warn,
  withBrain,
} from '../brain/index.js';
import type { Context } from '../context.js';
import { EXIT_OK, UsageError, clockOf } from '../context.js';
import { refreshAttribution } from '../remote/attribution.js';
import { authMe, checkTokenExpiry, openClient } from '../remote/auth.js';
import { CLIENT_TOKEN_PREFIX, type RemoteClient, RemoteError } from '../remote/client.js';
import {
  type CloneRemote,
  ENV,
  checkBrainId,
  checkDeviceName,
  checkTokenFile,
  cloneAsk,
  cloneOrigin,
  normalizeServerUrl,
  readCloneRemote,
  writeCloneRemote,
} from '../remote/config.js';
import { type TrustEntry, addTrust, pinTrustAccount, requireTrusted } from '../remote/trust.js';
import { type RemoteEngine, createRemoteEngine } from '../remote/engine.js';
import { CONFIG_FILE, SIDECAR_DIR } from '../store/index.js';
import { configPath } from '../store/config.js';
import { prepareRemote } from './connect.js';
import { GITIGNORE_LINE, ensureGitignoreLine, insideGitRepository } from './init.js';
import type { Command } from './types.js';

const cloneUsage = `Usage: somememos clone <server-url> <brain-id> [dir] [--token-file <path>]

Make a full offline copy of a brain on a server, in <dir> (default: a new
folder named after the brain): a local-mode brain whose notes are ordinary
files, with the event log, change records, index and scores. Every local
command then works offline. Run 'somememos sync' to send what you changed
(edits, reads, change records) and get what changed on the server.

The token comes from ${ENV.token}, or --token-file <path> (a file outside
<dir>; its path is recorded, never the token). The server's config supplies
the folder roles. <dir> must be empty or not exist yet.

Options:
  --token-file <path>  Read the token from this file (outside <dir>)
  --allow-insecure     Allow a plain http:// server on another host (trusted
                       networks only: the token travels unencrypted)
  --name <device-name> This copy's client id, shown in history and as the
                       commit author (1-40 letters, digits, '.', '_' or '-';
                       default: a random id). Give each device its own.

${GLOBAL_OPTIONS_HELP}

Output: what was copied. With --json: {root, server, brainId, clientId,
rounds, mutation, received: {notes, events, changes}}.

Examples:
  somememos clone https://brain.example.com garden ~/garden
`;

const syncUsage = `Usage: somememos sync [--server <url> --brain-id <id>] [--token-file <path>]

Sync this offline copy with its server: push what was done here (renames,
moves, new notes and folders, links and deletes as name records; edits,
each with the version it was based on; the events and change records logged
here), and pull everything that changed on the server since the last sync.
Renames made elsewhere arrive as name records: the files move, and links
that name them are respelled (files with uncommitted edits too; that is not
an edit). Scores are never sent: each copy computes them from the event log.

A note changed both here and on the server is a conflict: the server's
version stays, and this copy's is kept beside it as a new note,
<name>.conflict-<client>-<date>.md (nothing is lost). Merge it by hand and
delete the conflict file. A rename to a name already taken on the server,
or a folder moved inside itself, is refused: the server's name stays, and
sync says so.

The brain's shared config (everything in .somememos/config.json but
clientId: folder roles, half-lives, weights, ...) syncs too. Edit it here and
sync to send it; a change made on another device arrives on the next sync and
re-indexes this copy. If both changed it, nothing is synced until you choose
with 'somememos config pull' or 'somememos config push'. Notes in a folder
that becomes excluded stay on disk and on the server; they are just no
longer indexed or synced.

A brain made with 'somememos clone' knows its server. For a brain that began
on this machine, give --server and --brain-id once: the server's brain must
exist and declare the same folder roles; this brain's notes and history are
then pushed to it.

Options:
  --server <url>       The server, for a brain with none recorded
  --brain-id <id>      The brain on that server
  --token-file <path>  Read the token from this file (recorded)
  --allow-insecure     Allow a plain http:// server on another host (trusted
                       networks only: the token travels unencrypted)

${GLOBAL_OPTIONS_HELP}

Output: one summary line, then one line per conflict. With --json: {server,
brainId, rounds, mutation, pushed: {ops, applied, duplicates, events,
changes}, received: {names, notes, events, changes}, conflicts: [{id, path,
status, reason, conflictId, conflictPath}], waiting: [{id, path}], config:
"in-step"|"pushed"|"pulled", tooLarge: [{id, path, bytes}], renamed}.
A note too large to sync (over 2 MB) stays in this copy, and sync and status
name it with its size. Other copies get its name but not its text: there,
read says its text is not on that device, and saving or deleting it is
refused.

An offline copy made with somememos 0.6 or earlier (protocol 1) cannot sync
after it is upgraded: sync says how to start a fresh copy.

Examples:
  somememos sync
  somememos sync --server https://brain.example.com --brain-id garden
`;

export interface SyncRecord {
  server: string;
  brainId: string;
  rounds: number;
  mutation: number;
  pushed: { ops: number; applied: number; duplicates: number; events: number; changes: number };
  received: { names: number; notes: number; events: number; changes: number };
  conflicts: engine.SyncConflict[];
  /** Notes changed on both sides, still waiting for the next round. */
  waiting: engine.NoteName[];
  /** The shared config: unchanged, this copy's change sent, or the server's taken. */
  config: engine.ConfigStep;
  /** Notes too large to sync, with their sizes in bytes: they stay in this copy only. */
  tooLarge: (engine.NoteName & { bytes: number })[];
  /** True when the server's names reordered this copy's own (files were respelled). */
  renamed: boolean;
}

const SYNC_MAX_MB = coreSync.SYNC_LIMITS.maxNoteBytes / (1024 * 1024);

/** A size in bytes as megabytes, one decimal ("2.4 MB"). */
export function megabytes(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** The warning for notes too large to sync, which stay in this copy (sync and status print it). */
export function tooLargeLine(
  notes: readonly { id: string; path: string | null; bytes: number }[],
  display: (path: string) => string,
): string {
  const one = notes.length === 1;
  const list = notes
    .map((n) => `${n.path === null ? n.id : display(n.path)} (${megabytes(n.bytes)})`)
    .join(', ');
  return `${plural(notes.length, 'note')} too large to sync (over ${SYNC_MAX_MB} MB) ${one ? 'stays' : 'stay'} in this copy only: ${list}; other copies see ${one ? 'its' : 'their'} name${one ? '' : 's'} but not ${one ? 'its' : 'their'} text; split ${one ? 'it' : 'them'} to sync`;
}

/**
 * The shared config's side of sync for an offline copy (core's
 * `SharedConfigSync`): this copy's config is `.somememos/config.json`, and a
 * config taken from the server is written there and re-indexed with core's
 * `applyConfigChange`. `current()` and `engine()` follow every change.
 */
export function cloneConfigSync(
  brain: Brain,
  server: RemoteEngine,
): { io: engine.SharedConfigSync; engine: () => engine.Engine; config: () => storage.BrainConfig } {
  let config = brain.config;
  let current = brain.engine;
  const io: engine.SharedConfigSync = {
    current: () => config,
    readState: () => coreSync.readSyncState(brain.stores.meta),
    record: (revision, key) => coreSync.recordConfigRevision(brain.stores.meta, revision, key),
    async apply(next) {
      await engine.applyConfigChange({
        stores: brain.stores,
        text: brain.working,
        from: config,
        to: next,
        now: brain.now,
      });
      writeFileSync(configPath(brain.root), storage.serializeBrainConfig(next));
      config = next;
      current = engine.createEngine({
        stores: brain.stores,
        text: brain.working,
        config: next,
        now: brain.now,
        onConfigChange: (c) => {
          writeFileSync(configPath(brain.root), storage.serializeBrainConfig(c));
          config = c;
        },
      });
    },
    get: () => server.getConfig(),
    put: (request) => server.putConfig(request),
  };
  return { io, engine: () => current, config: () => config };
}

/** What to do about a shared-config conflict, as a command error. */
export function configConflictError(error: coreSync.ConfigConflictError): CommandError {
  return new CommandError(
    `the brain's shared config (folder roles and settings) was changed both in this copy and on the server (now revision ${error.server.revision}), so nothing was synced; run 'somememos config' to compare, then 'somememos config pull' to take the server's or 'somememos config push' to replace it with this copy's`,
  );
}

/**
 * Pins an offline copy to its account (security review of the sign-in
 * code; client review, finding 2): on a server with sign-in, the first sync
 * records the account the token belongs to in this user's trusted-folders
 * list (and in remote.json, as a second check), and from then on a token of
 * any other account is refused before anything is sent, so a copy is never
 * merged into another account's second brain. The list is the pin that
 * counts: a prepared copy can leave remote.json's pin out or forge it, but
 * not the list. Every later request names the pinned account, so the server
 * refuses another too. Returns the copy's remote, pinned.
 */
export async function checkCloneAccount(
  ctx: Context,
  brain: Brain,
  remote: CloneRemote,
  client: RemoteClient,
  trust: TrustEntry | null,
): Promise<CloneRemote> {
  let me: Awaited<ReturnType<typeof authMe>>;
  try {
    me = await authMe(client);
  } catch (error) {
    // A server with no auth route has no sign-in either.
    if (!(error instanceof RemoteError) || error.status !== 404) throw error;
    me = { mode: 'single', signedIn: true };
  }
  const host = new URL(remote.server).host;
  const listed = trust?.account ?? null;
  const filed = remote.account ?? null;
  if (listed && filed && listed.id !== filed.id) {
    throw new CommandError(
      `${SIDECAR_DIR}/remote.json says this copy belongs to the account ${filed.email}, but it was set up on this machine for ${listed.email}, so nothing was synced; if the folder was changed by someone else, do not use it; otherwise make a fresh copy with 'somememos clone ${remote.server} <brain id>'`,
    );
  }
  const pinned = listed ?? filed;
  if (me.mode === 'single') {
    if (pinned) {
      throw new CommandError(
        `this copy belongs to the account ${pinned.email} on ${host}, which now runs without sign-in (single-user mode), so it was not synced; if that is intended, make a fresh copy with 'somememos clone ${remote.server} <brain id>'`,
      );
    }
    return remote;
  }
  if (!me.signedIn || !me.account) return remote; // the sync itself says the token was refused
  if (pinned && pinned.id !== me.account.id) {
    throw new CommandError(
      `this copy belongs to the account ${pinned.email}, but the token is ${me.account.email}'s, so nothing was synced; log in as ${pinned.email} (somememos login ${remote.server}), or make a fresh copy for ${me.account.email} with 'somememos clone ${remote.server} <brain id>'`,
    );
  }
  const account = { id: me.account.id, email: me.account.email };
  client.pinAccount(account.id);
  if (trust && (listed?.id !== account.id || listed.email !== account.email)) {
    pinTrustAccount(ctx.env, trust.folder, account);
  }
  if (filed && filed.id === account.id && filed.email === account.email) return remote;
  // First sync with this account (or its address changed): pin it in remote.json too.
  const next: CloneRemote = { ...remote, account };
  writeCloneRemote(brain.root, next);
  return next;
}

/** Runs core's sync loop against the server and adds up the rounds. */
export async function syncWithServer(
  ctx: Context,
  brain: Brain,
  remote: CloneRemote,
  allowInsecure = false,
): Promise<SyncRecord> {
  const converted = await brain.stores.meta.get(META_V1_CLONE);
  if (converted !== undefined) throw convertedCloneError(brain, remote);
  const { client, credential } = openClient(ctx, {
    server: remote.server,
    brainId: remote.brainId,
    clientId: brain.config.clientId,
    origin: cloneOrigin(brain.root, remote),
    allowInsecure,
  });
  await checkCloneAccount(ctx, brain, remote, client, credential.trust);
  const server = createRemoteEngine(client);
  const shared = cloneConfigSync(brain, server);
  let result: engine.RunSyncResult;
  try {
    result = await engine.runSync(shared.engine, (request) => server.sync(request), {
      config: shared.io,
    });
  } catch (error) {
    if (error instanceof coreSync.ConfigConflictError) throw configConflictError(error);
    throw error;
  }
  // Who made each change, for log offline: only a server with sign-in knows
  // (a client token); a failure here never fails the sync.
  if (credential.token.startsWith(CLIENT_TOKEN_PREFIX)) {
    await refreshAttribution(brain.root, shared.engine(), server).catch(() => undefined);
  }
  await checkTokenExpiry(ctx, client, credential);
  const sum = (pick: (o: engine.SyncOutcome) => number) =>
    result.outcomes.reduce((n, o) => n + pick(o), 0);
  const named = async (ids: readonly string[]): Promise<engine.NoteName[]> => {
    if (ids.length === 0) return [];
    const titles = new Map((await shared.engine().noteTitles()).map((t) => [t.id, t.path]));
    return ids.map((id) => ({ id, path: titles.get(id) ?? null }));
  };
  return {
    server: remote.server,
    brainId: remote.brainId,
    rounds: result.rounds,
    mutation: result.mutation,
    pushed: {
      ops: sum((o) => o.pushed.ops),
      applied: sum((o) => o.pushed.applied),
      duplicates: sum((o) => o.pushed.duplicates),
      events: sum((o) => o.pushed.events),
      changes: sum((o) => o.pushed.changes),
    },
    received: {
      names: sum((o) => o.received.names),
      notes: sum((o) => o.received.notes),
      events: sum((o) => o.received.events),
      changes: sum((o) => o.received.changes),
    },
    conflicts: result.conflicts,
    waiting: await named(result.waiting),
    config: result.config ?? 'in-step',
    tooLarge: (await named(result.tooLarge.map((t) => t.id))).map((n, i) => ({
      ...n,
      bytes: result.tooLarge[i]?.bytes ?? 0,
    })),
    renamed: result.outcomes.some((o) => o.renamed),
  };
}

const REJECTED: Readonly<Record<string, string>> = {
  'name-taken': 'its new name is taken on the server, so it keeps the server’s name',
  cycle: 'a folder cannot move inside itself, so it stays where the server has it',
  claimed: 'another copy placed it first',
  'source-immutable': 'sources are immutable once they exist',
  excluded: 'its folder is excluded on the server',
  'depends-on-rejected': 'it depended on another change that was refused',
};

/** A copy converted from version 1 cannot sync: its ids are its own (PLAN.md section 4, "Upgrading"). */
function convertedCloneError(brain: Brain, remote: CloneRemote): CommandError {
  return new CommandError(
    `this offline copy was upgraded from somememos 0.6 or earlier, and its notes got ids of their own, so it cannot sync with brain ${remote.brainId} on ${remote.server}. Start a fresh copy: if this copy has changes that were never synced, save them first (copy the notes you changed somewhere else, or run 'somememos export --output <file>'); then run 'somememos clone ${remote.server} ${remote.brainId} <new folder>', copy your changed notes into it, and run 'somememos commit' and 'somememos sync' there. ${brain.root} itself is left as it is`,
  );
}

function conflictLine(brain: Brain, c: engine.SyncConflict): string {
  const where = c.path === null ? c.id : brain.displayPath(c.path);
  if (c.status === 'rejected') {
    const why = REJECTED[c.reason ?? ''] ?? `the server refused it (${c.reason ?? 'rejected'})`;
    return `not synced: ${where}: ${why}`;
  }
  const kept = c.conflictPath
    ? `this copy's version is kept as ${brain.displayPath(c.conflictPath)}`
    : 'this copy had no version to keep';
  return `conflict: ${where} now has the server's version; ${kept}; merge by hand, then delete the conflict file and sync again`;
}

function formatSync(r: SyncRecord): string {
  return `synced with brain ${r.brainId} on ${r.server}: pushed ${plural(r.pushed.ops, 'change')} (${r.pushed.applied} applied), ${plural(r.pushed.events, 'event')}, ${plural(r.pushed.changes, 'change record')}; received ${plural(r.received.names, 'name record')}, ${plural(r.received.notes, 'note')}, ${plural(r.received.events, 'event')}, ${plural(r.received.changes, 'change record')}${r.conflicts.length > 0 ? `; ${plural(r.conflicts.length, 'conflict')}` : ''}${r.config === 'pushed' ? '; sent this copy’s shared config' : r.config === 'pulled' ? '; took the server’s shared config' : ''}`;
}

export const cloneCommand: Command = {
  name: 'clone',
  summary: 'Make an offline copy of a brain on a server (then: sync)',
  usage: cloneUsage,
  async run(args, ctx) {
    const { values, positionals, globals } = parseCommandArgs(
      args,
      {
        'token-file': { type: 'string' },
        'allow-insecure': { type: 'boolean' },
        name: { type: 'string' },
      },
      { allowPositionals: true },
    );
    if (globals.help) {
      ctx.stdout(cloneUsage);
      return EXIT_OK;
    }
    if (values.name !== undefined) checkDeviceName(values.name);
    const allowInsecure = values['allow-insecure'] === true;
    const prepared = await prepareRemote(ctx, positionals, values['token-file'], (id) => id, {
      allowInsecure,
      name: values.name,
    });
    const root = prepared.root;
    let entries: string[] = [];
    try {
      entries = readdirSync(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (entries.length > 0) {
      throw new CommandError(`${root} is not empty; clone into a new or empty folder`);
    }
    const config = storage.parseBrainConfig(
      { ...prepared.brain.config, clientId: prepared.clientId },
      `the server's config for brain ${prepared.brainId}`,
    );
    mkdirSync(join(root, SIDECAR_DIR), { recursive: true });
    writeFileSync(join(root, SIDECAR_DIR, CONFIG_FILE), storage.serializeBrainConfig(config), {
      flag: 'wx',
    });
    const remote: CloneRemote = {
      server: prepared.server,
      brainId: prepared.brainId,
      tokenFile: prepared.tokenFile,
    };
    writeCloneRemote(root, remote);
    if (insideGitRepository(root)) ensureGitignoreLine(root, GITIGNORE_LINE);
    // Set up here, by this user: the copy's settings are trusted on this machine.
    addTrust(ctx.env, root, cloneAsk(remote), 'clone', clockOf(ctx)(), prepared.account);

    return withBrain(ctx, { brain: root, remind: false }, async (brain) => {
      const synced = await syncWithServer(ctx, brain, remote, allowInsecure);
      const status = await brain.engine.status();
      const record = {
        root,
        server: remote.server,
        brainId: remote.brainId,
        clientId: config.clientId,
        rounds: synced.rounds,
        mutation: synced.mutation,
        received: synced.received,
      };
      emit(ctx, globals.json, record, (r) => [
        `cloned brain ${r.brainId} from ${r.server} into ${r.root}`,
        `  ${plural(status.notes.total, 'note')}, ${plural(r.received.events, 'event')}, ${plural(r.received.changes, 'change record')}`,
        `next: cd ${r.root}; work offline with the local commands; somememos sync to send and get changes`,
      ]);
      return EXIT_OK;
    });
  },
};

export const syncCommand: Command = {
  name: 'sync',
  summary: 'Sync an offline copy with its server (push and pull changes)',
  usage: syncUsage,
  async run(args, ctx) {
    const { values, positionals, globals } = parseCommandArgs(args, {
      server: { type: 'string' },
      'brain-id': { type: 'string' },
      'token-file': { type: 'string' },
      'allow-insecure': { type: 'boolean' },
    });
    if (globals.help) {
      ctx.stdout(syncUsage);
      return EXIT_OK;
    }
    if (positionals.length > 0) throw new UsageError('sync takes no arguments');
    if ((values.server === undefined) !== (values['brain-id'] === undefined)) {
      throw new UsageError('give --server and --brain-id together');
    }
    return withBrain(ctx, brainOptions(globals, { remind: false }), async (brain) => {
      let remote = readCloneRemote(brain.root);
      if (values.server !== undefined) {
        const given: CloneRemote = {
          server: normalizeServerUrl(values.server),
          brainId: checkBrainId(values['brain-id'] as string),
          tokenFile:
            values['token-file'] === undefined
              ? (remote?.tokenFile ?? null)
              : checkTokenFile(ctx.cwd, values['token-file'], brain.root),
        };
        if (remote && (remote.server !== given.server || remote.brainId !== given.brainId)) {
          throw new CommandError(
            `this brain already syncs with brain ${remote.brainId} on ${remote.server}; edit or delete ${SIDECAR_DIR}/remote.json to change that`,
          );
        }
        if (!remote) {
          await checkSameRoles(ctx, brain, given, values['allow-insecure'] === true);
          writeCloneRemote(brain.root, given);
        }
        remote = given;
        // Given on the command line: this user's word, so trusted on this machine.
        trustCopy(ctx, brain, remote);
      } else if (values['token-file'] !== undefined && remote) {
        // The server is still the folder's word: only a copy trusted already
        // may change its token file this way.
        requireTrusted(ctx.env, brain.root, cloneAsk(remote));
        remote = {
          ...remote,
          tokenFile: checkTokenFile(ctx.cwd, values['token-file'], brain.root),
        };
        writeCloneRemote(brain.root, remote);
        trustCopy(ctx, brain, remote);
      }
      if (!remote) {
        throw new CommandError(
          `this brain has no server to sync with: make an offline copy with 'somememos clone <server-url> <brain-id>', or give this brain a server once with 'somememos sync --server <url> --brain-id <id>'`,
        );
      }
      const record = await syncWithServer(ctx, brain, remote, values['allow-insecure'] === true);
      emit(ctx, globals.json, record, formatSync);
      if (!globals.json) {
        for (const c of record.conflicts) warn(ctx, conflictLine(brain, c));
        if (record.waiting.length > 0) {
          warn(
            ctx,
            `${plural(record.waiting.length, 'note')} changed on both sides is still waiting; run somememos sync again`,
          );
        }
        if (record.tooLarge.length > 0) {
          warn(
            ctx,
            tooLargeLine(record.tooLarge, (p) => brain.displayPath(p)),
          );
        }
      }
      return EXIT_OK;
    });
  },
};

/**
 * Records an offline copy's settings, given on this command line, as
 * trusted. An entry for the same server and brain keeps its pinned account.
 */
function trustCopy(ctx: Context, brain: Brain, remote: CloneRemote): void {
  addTrust(ctx.env, brain.root, cloneAsk(remote), 'sync', clockOf(ctx)());
}

/** A brain that began here may join a server brain only with the same folder roles. */
async function checkSameRoles(
  ctx: Context,
  brain: Brain,
  remote: CloneRemote,
  allowInsecure: boolean,
): Promise<void> {
  const { client } = openClient(ctx, {
    server: remote.server,
    brainId: remote.brainId,
    clientId: brain.config.clientId,
    origin: { kind: 'argument', tokenFile: remote.tokenFile },
    allowInsecure,
  });
  const info = await createRemoteEngine(client).brainInfo();
  const canonical = (roles: object) => JSON.stringify(sortDeep(roles));
  if (canonical(info.config.roles) !== canonical(brain.config.roles)) {
    throw new CommandError(
      `brain ${remote.brainId} on the server declares other folder roles than this brain; they must match before the first sync`,
    );
  }
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, sortDeep((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}
