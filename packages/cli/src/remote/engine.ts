// Core's `Engine` over the server's HTTP routes (PLAN.md section 7, "Remote
// clients use the engine over HTTP"): every call is one request, and the
// server's engine logs the read, edit and mention events. The engine routes
// send and receive visible text with the names revision it was rendered at
// (`NoteView.namesRevision`, `asOf`; "Sync protocol, version 2").
//
// Renames, moves and deletes go through the change-set route
// (`POST …/changes`, `sync.BatchRequest`), whose shape core freezes; the
// working folder's ops (./ops.ts) build them, because they need the folder's
// copy of the name table to name objects by id. Methods the server does not
// offer (an index pass, the local-mode commit, export and import, and an
// offline copy's side of sync) throw a `CommandError` saying they are not
// available in remote mode.
//
// TODO(server routes): the server is being rewritten for protocol 2 and its
// routes will be documented in docs/server.md. These are the shapes this
// client assumes; each `TODO(route)` below marks one to confirm:
//   GET    …/notes/{ref}                NoteView (ref: a note id, or a path)
//   PUT    …/notes/{ref}                {text, baseHash?, message?, asOf?} -> SaveResult
//   GET    …/notes/{id}/history         RemoteNoteHistory
//   POST   …/notes/{id}/restore         {commit, message?, baseHash?} -> SaveResult
//   GET    …/log?note=&op=&q=&since=&until=&limit=&all=   {changes: ChangeView[]}
//   GET    …/status                     EngineStatus
//   GET    …/titles                     {notes: NoteTitle[]}
//   GET    …/dangling                   {dangling: DanglingView[]}
//   GET    …/links                      {links: LinkObjectView[]}
//   GET    …/diary?date=, POST …/diary  DiaryPath, DiaryEntry
//   GET    …/names?since=               sync.NamesResponse (PLAN.md section 4)
//   POST   …/changes                    sync.BatchRequest -> sync.BatchResult
// Links (create, retarget, delete) and folder deletes have no route yet.

import { type engine, storage, sync as coreSync, type sync } from '@somememos/core';
import { CommandError } from '../brain/output.js';
import { type RemoteClient, RemoteError, SYNC_TIMEOUT_MS, encodeNotePath } from './client.js';

type Engine = engine.Engine;

/** The server's brain record: `GET /api/brains/{id}`. */
export interface RemoteBrainInfo {
  readonly id: string;
  readonly createdAt: number;
  readonly mutation: number;
  /** The brain's config without a client id. */
  readonly config: Omit<storage.BrainConfig, 'clientId'>;
}

/** A note version: `GET …/notes/{id}/history` (TODO(route): shape to confirm with docs/server.md). */
export interface RemoteNoteVersion {
  /** The note's path as of this version; null when the version deleted it. */
  readonly path: string | null;
  readonly mutation: number;
  readonly commit: string;
  /** The stored form's hash; null for a delete. */
  readonly hash: string | null;
  readonly time: number;
  readonly client: string;
  readonly message: string;
}

export interface RemoteNoteHistory {
  readonly id: storage.NoteId;
  /** The note's current path; null when it is not placed. */
  readonly path: string | null;
  readonly versions: RemoteNoteVersion[];
}

/** The engine over HTTP, plus the routes that have no engine method. */
export interface RemoteEngine extends Engine {
  readonly client: RemoteClient;
  /** The brain's record and config (cached after the first call). */
  brainInfo(): Promise<RemoteBrainInfo>;
  /** The brain's config with this client's id, as core parses it. */
  brainConfig(): Promise<storage.BrainConfig>;
  /** Forgets the cached brain record (a folder move may have rewritten role patterns). */
  forgetBrainInfo(): void;
  /** `GET …/names?since=`: the name entries the server accepted after `since`. */
  namesSince(since: number): Promise<sync.NamesResponse>;
  history(id: string, limit?: number): Promise<RemoteNoteHistory>;
  restore(
    id: string,
    commit: string,
    options?: { readonly message?: string | null; readonly baseHash?: string | null },
  ): Promise<engine.SaveResult>;
  /**
   * One sync round (`POST …/sync`), for an offline copy's `runSync`. A 409
   * `config-changed` becomes a `sync.ConfigChangedError`.
   */
  sync(request: sync.SyncRequest): Promise<sync.SyncResponse>;
  /**
   * One change set (`POST …/changes`): every op applied, as one change
   * record and one commit, or none (status `conflict`, with each failed op).
   */
  changes(request: sync.BatchRequest): Promise<sync.BatchResult>;
  /** The brain's shared config and its revision (`GET …/config`). */
  getConfig(): Promise<sync.ConfigView>;
  /** Replaces the shared config (`PUT …/config`); a stale base resolves to status `conflict`. */
  putConfig(request: sync.ConfigPutRequest): Promise<sync.ConfigPutResult>;
}

/** The config a 409 `config-changed`/`config-conflict` carries, or null. */
function staleConfig(error: unknown, code: string): sync.ConfigView | null {
  if (!(error instanceof RemoteError) || error.status !== 409 || error.code !== code) return null;
  const { config, revision } = error.details as { config?: unknown; revision?: unknown };
  if (typeof revision !== 'number' || !config || typeof config !== 'object') return null;
  return { revision, config: config as sync.SharedConfig };
}

/** Thrown by engine methods the server does not offer. */
export class NotInRemoteModeError extends CommandError {
  override name = 'NotInRemoteModeError';
}

function unavailable(what: string, hint: string): never {
  throw new NotInRemoteModeError(`${what} is not available in remote mode: ${hint}`);
}

/** A note ref in a URL: an id as it is, a path with each segment encoded. */
const noteRef = (ref: string) =>
  ref.endsWith('.md') ? encodeNotePath(ref) : encodeURIComponent(ref);

export function createRemoteEngine(client: RemoteClient): RemoteEngine {
  let info: Promise<RemoteBrainInfo> | null = null;
  let parsedConfig: storage.BrainConfig | null = null;

  const brainInfo = (): Promise<RemoteBrainInfo> => {
    info ??= client.brain<RemoteBrainInfo>('GET', '').catch((error: unknown) => {
      info = null;
      throw error;
    });
    return info;
  };
  const brainConfig = async (): Promise<storage.BrainConfig> => {
    if (parsedConfig) return parsedConfig;
    const { config } = await brainInfo();
    parsedConfig = storage.parseBrainConfig(
      { ...config, clientId: client.clientId },
      `the server's config for brain ${client.brainId}`,
    );
    return parsedConfig;
  };
  const note = (ref: string, suffix = '') => `notes/${noteRef(ref)}${suffix}`;
  const viaFolder = (what: string) =>
    unavailable(what, 'the working folder does it (somememos mv, rm, commit)');

  const remote: RemoteEngine = {
    client,
    get config(): storage.BrainConfig {
      if (parsedConfig) return parsedConfig;
      return unavailable('the brain config', 'call brainConfig() first');
    },
    brainInfo,
    brainConfig,
    forgetBrainInfo() {
      info = null;
      parsedConfig = null;
    },

    index: async () => unavailable('somememos index', 'the server indexes its brain itself'),
    search: (query, options = {}) =>
      client.brain('GET', 'search', {
        query: {
          q: query,
          mode: options.mode,
          limit: options.limit,
          since: options.since,
          until: options.until,
        },
      }),
    list: (mode = 'hot', options = {}) =>
      client.brain('GET', 'list', { query: { mode, limit: options.limit } }),
    // TODO(route): GET …/notes/{ref}, a NoteView of visible text with namesRevision.
    readNote: (ref, options = {}) =>
      client.brain('GET', note(ref), {
        query: options.record === false ? { record: false } : {},
      }),
    // TODO(route): PUT …/notes/{ref} with asOf.
    saveNote: (ref, text, options = {}) =>
      client.brain('PUT', note(ref), {
        body: {
          text,
          ...(options.baseHash !== undefined ? { baseHash: options.baseHash } : {}),
          ...(options.asOf !== undefined ? { asOf: options.asOf } : {}),
          ...(options.message !== undefined && options.message !== null
            ? { message: options.message }
            : {}),
        },
        // A repeated PUT is refused as a conflict whose current hash is the
        // text's own, which the caller treats as saved.
        idempotent: options.baseHash !== undefined,
        resultStatuses: [409],
      }),
    saveStored: async () => unavailable('saving stored text', 'it is for offline copies'),
    move: async () => viaFolder('engine.move'),
    deleteNote: async () => viaFolder('engine.deleteNote'),
    deleteFolder: async () =>
      unavailable(
        'deleting a folder',
        'the server has no route for it yet; delete it in the web app',
      ),
    folders: async () => viaFolder('engine.folders'),
    createLink: async () =>
      unavailable(
        'making a link',
        'the server has no route for it yet; use the web app ("Add another name")',
      ),
    retargetLink: async () =>
      unavailable('retargeting a link', 'the server has no route for it yet; use the web app'),
    deleteLink: async () =>
      unavailable('deleting a link', 'the server has no route for it yet; use the web app'),
    // TODO(route): GET …/links.
    links: async () =>
      (await client.brain<{ links: engine.LinkObjectView[] }>('GET', 'links')).links,
    brokenLinks: async () =>
      (await client.brain<{ links: engine.LinkObjectView[] }>('GET', 'links')).links.filter(
        (l) => l.broken,
      ),
    names: async () => unavailable('engine.names', 'the working folder keeps names.json'),
    render: async () => unavailable('rendering stored text', 'the server renders what it sends'),
    commit: async () =>
      unavailable(
        'the local-mode commit',
        'somememos commit sends the working folder’s edited files instead',
      ),
    // TODO(route): GET …/log with `note` (an id or a path).
    log: async (options = {}) =>
      (
        await client.brain<{ changes: engine.ChangeView[] }>('GET', 'log', {
          query: {
            note: options.note,
            op: options.op,
            q: options.query,
            since: options.since,
            until: options.until,
            limit: options.limit,
            all: options.all,
          },
        })
      ).changes,
    status: () => client.brain('GET', 'status'),
    noteTitles: async () =>
      (await client.brain<{ notes: engine.NoteTitle[] }>('GET', 'titles')).notes,
    danglingLinks: async () =>
      (await client.brain<{ dangling: engine.DanglingView[] }>('GET', 'dangling')).dangling,
    diaryPath: (date) => client.brain('GET', 'diary', { query: { date } }),
    ensureDiary: (date) =>
      client.brain('POST', 'diary', { body: date === undefined ? {} : { date }, idempotent: true }),
    exportLog: async () =>
      unavailable('somememos export', 'clone the brain (somememos clone) and export the copy'),
    importLog: async () =>
      unavailable('somememos import-log', 'import into a local brain and sync'),
    applyRemote: async () => unavailable('applyRemote', 'it is the server’s side of sync'),
    syncStatus: async () => unavailable('sync', 'a working folder holds no copy to sync'),
    prepareSync: async () => unavailable('sync', 'a working folder holds no copy to sync'),
    applySync: async () => unavailable('sync', 'a working folder holds no copy to sync'),
    resetSync: async () => unavailable('sync', 'a working folder holds no copy to sync'),
    conflictOriginals: async () => ({}),

    async namesSince(since) {
      const raw = await client.brain<unknown>('GET', 'names', { query: { since } });
      const parsed = coreSync.parseWith(coreSync.NamesResponseSchema, raw);
      if (!parsed.ok) {
        throw new RemoteError(
          `the server's name table is not in the expected shape (${coreSync.issueMessage(parsed.issue, 'the response')}); update somememos`,
          200,
          'bad-response',
        );
      }
      return parsed.value;
    },
    // TODO(route): GET …/notes/{id}/history.
    history: (id, limit) => client.brain('GET', note(id, '/history'), { query: { limit } }),
    // TODO(route): POST …/notes/{id}/restore.
    restore: (id, commit, options = {}) =>
      client.brain('POST', note(id, '/restore'), {
        body: {
          commit,
          ...(options.message ? { message: options.message } : {}),
          ...(options.baseHash !== undefined ? { baseHash: options.baseHash } : {}),
        },
        resultStatuses: [409],
      }),
    sync: async (request) => {
      try {
        return await client.brain<sync.SyncResponse>('POST', 'sync', {
          body: request,
          idempotent: true, // retries re-send the same ids (PLAN.md section 7)
          timeoutMs: SYNC_TIMEOUT_MS,
        });
      } catch (error) {
        const view = staleConfig(error, 'config-changed');
        if (view) throw new coreSync.ConfigChangedError(view);
        throw error;
      }
    },
    changes: (request) =>
      client.brain<sync.BatchResult>('POST', 'changes', {
        body: request,
        // Every op carries its base, so a repeated request is all `unchanged`.
        idempotent: true,
        resultStatuses: [409],
        timeoutMs: SYNC_TIMEOUT_MS,
      }),
    getConfig: () => client.brain<sync.ConfigView>('GET', 'config'),
    putConfig: async (request) => {
      try {
        return await client.brain<sync.ConfigPutResult>('PUT', 'config', {
          body: request,
          idempotent: true,
        });
      } catch (error) {
        const view = staleConfig(error, 'config-conflict');
        if (view) return { status: 'conflict', ...view };
        throw error;
      }
    },
  };
  return remote;
}
