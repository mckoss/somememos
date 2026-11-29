// The brain inside the worker: the two databases, the stores, the text store
// (each note's stored form by id, beside the event log) and the engine, and
// the host operations the page can't do through the engine (import, export,
// config, reset, the upgrade from version 1). ./worker.ts wires it to
// messages; where the databases live (OPFS or memory) is a
// `DatabaseProvider`.
//
// Opening: the stores first (a version 1 file is converted in place there,
// in one transaction; ./upgrade.ts is the app's side of that), then the text
// store, then `refreshNames` (the names history is empty after a conversion).
//
// Every request runs one at a time, in arrival order, whichever tab sent it.
// An import holds that queue from `importBegin` to `importEnd`, so nothing
// indexes a half-written import (an idle import is abandoned after
// `IMPORT_IDLE_MS`, so a closed tab can't hold the brain forever).

import { engine, markdown, names, storage, type indexing } from '@somememos/core';
import {
  createSqliteStores,
  createSqliteTextStore,
  eventsSchemaVersion,
  type SqlDriver,
  type SqliteStores,
} from '@somememos/sqlite-store';
import type { ImportFile } from './host.ts';
import { importNotes, type ImportRename, type ImportedFile } from './import-notes.ts';
import { ENGINE_METHODS, type EngineMethod, type Target, type WorkerStorage } from './protocol.ts';
import {
  META_CONNECTION,
  META_LAST_BRAIN,
  SyncController,
  type SyncControllerDeps,
  type SyncEventMessage,
} from './sync-controller.ts';
import {
  META_UPGRADE,
  noteUpgrade,
  settleUpgrade,
  upgradeNotice,
  upgradeRecord,
  type UpgradeNotice,
} from './upgrade.ts';
import { ZipWriter } from './zip.ts';

/** The event log's name inside an export archive, beside the notes. */
export const EXPORT_LOG_NAME = 'events.jsonl';

/** Where the brain's two databases live. */
export interface DatabaseProvider {
  readonly storage: WorkerStorage;
  /** Opens (creating if needed) the original-data and derived databases. */
  open(): { events: SqlDriver; index: SqlDriver };
  /** Deletes both databases. They are closed when this is called. */
  wipe(): Promise<void>;
}

/** The durable meta key that holds the brain's config (beside the event log). */
export const META_CONFIG = 'web.config';

/** An import with no chunk for this long is abandoned and the queue released. */
export const IMPORT_IDLE_MS = 60_000;

/** Written by the index pass when an index that had a baseline was emptied. */
const EMPTY_INDEX_WARNING = 'the index was empty, so changes made since the last pass';

interface ActiveImport {
  readonly id: number;
  /** True when the brain held no notes at `importBegin`: this import is the baseline. */
  readonly baseline: boolean;
  /** Files received so far, named and written at `importEnd` (all names first, then the texts). */
  readonly files: ImportedFile[];
  /** Paths received, so a path sent twice in one import is taken once. */
  readonly paths: Set<string>;
  skipped: number;
  idle: ReturnType<typeof setTimeout> | undefined;
  release(): void;
}

/** What `importEnd` returns (`ImportResult` in ./host.ts). */
export interface ImportEndResult {
  readonly imported: number;
  readonly skipped: number;
  readonly renamed: ImportRename[];
  readonly index: indexing.IndexSummary;
}

export interface BrainServiceOptions {
  /** The app's origin, where the server's `/api` is. Without it there is no sync. */
  readonly origin?: string;
  /** Receives sync status changes, to pass to the page. */
  readonly emit?: (event: SyncEventMessage) => void;
  /** For tests: the network, the timers and the schedule sync uses. */
  readonly sync?: Pick<SyncControllerDeps, 'fetch' | 'timers' | 'schedule'>;
}

/** Engine calls after which the brain may have something new to sync. */
const CHANGE_METHODS: ReadonlySet<string> = new Set([
  'saveNote',
  'saveStored',
  'move',
  'deleteNote',
  'deleteFolder',
  'createFolder',
  'createLink',
  'retargetLink',
  'deleteLink',
  'commit',
  'importLog',
  'ensureDiary',
  'createGuidance',
  'index',
]);

export interface BrainService {
  readonly storage: WorkerStorage;
  readonly config: storage.BrainConfig;
  /** Runs one request (see `HostCalls` in ./protocol.ts for the host methods). */
  handle(target: Target, method: string, args: readonly unknown[]): Promise<unknown>;
  close(): void;
}

const ENGINE_METHOD_SET: ReadonlySet<string> = new Set(ENGINE_METHODS);

function invalid(message: string): never {
  throw new engine.EngineError('invalid-argument', message);
}

export async function openBrainService(
  provider: DatabaseProvider,
  options: BrainServiceOptions = {},
): Promise<BrainService> {
  let stores!: SqliteStores;
  let events!: SqlDriver;
  let text!: storage.NoteTextStore;
  let config!: storage.BrainConfig;
  let current!: engine.Engine;

  const makeEngine = (): engine.Engine =>
    engine.createEngine({
      stores,
      text,
      config,
      // A folder move rewrote role patterns: keep the new config (it reaches
      // the server and the other devices as a shared-config change).
      onConfigChange: async (next) => {
        config = next;
        await stores.meta.set(META_CONFIG, storage.serializeBrainConfig(next));
      },
    });

  const openAll = async (): Promise<void> => {
    const dbs = provider.open();
    try {
      // A version 1 file: decide what sync must do before it is converted.
      if (eventsSchemaVersion(dbs.events) === 1) await noteUpgrade(dbs.events);
      stores = createSqliteStores({ events: dbs.events, index: dbs.index });
    } catch (error) {
      dbs.events.close();
      dbs.index.close();
      throw error;
    }
    events = dbs.events;
    // After the stores: they create (or convert) the table it lives in.
    text = createSqliteTextStore(dbs.events);
    await storage.refreshNames(stores.events, stores.names);
    const saved = await stores.meta.get(META_CONFIG);
    if (saved === undefined) {
      config = storage.defaultBrainConfig(storage.newId());
      await stores.meta.set(META_CONFIG, storage.serializeBrainConfig(config));
    } else {
      config = storage.parseBrainConfig(JSON.parse(saved), 'the saved second brain config');
    }
    // A config change interrupted before its re-index finished is finished now.
    await engine.reconcileConfig({ stores, text, config });
    current = makeEngine();
    // The conversion stores the notes' text but indexes nothing: without a
    // first index pass the converted notes are in no list, search or link
    // index. Run it here, as a baseline (no events), until it has run once.
    if (
      stores.storedV1Conversion() !== null &&
      (await current.status()).firstIndexedAt === null &&
      (await text.list()).length > 0
    ) {
      await current.index();
    }
    await settleUpgrade(stores.meta, async () => (await current.status()).changes);
  };

  await openAll();

  // --- One request at a time.
  let tail: Promise<unknown> = Promise.resolve();
  const queue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  };

  // --- Import.
  let nextImport = 1;
  let active: ActiveImport | undefined;

  const touch = (imp: ActiveImport): void => {
    if (imp.idle !== undefined) clearTimeout(imp.idle);
    imp.idle = setTimeout(() => {
      if (active === imp) endImport(imp);
    }, IMPORT_IDLE_MS);
  };
  const endImport = (imp: ActiveImport): void => {
    if (imp.idle !== undefined) clearTimeout(imp.idle);
    if (active === imp) active = undefined;
    imp.files.length = 0;
    imp.release();
  };
  const activeImport = (id: unknown): ActiveImport => {
    if (!active || active.id !== id) invalid('no such import (it ended, or was abandoned)');
    return active;
  };

  const importBegin = (): Promise<number> =>
    new Promise<number>((resolve, reject) => {
      void queue(async () => {
        let release!: () => void;
        const held = new Promise<void>((r) => (release = r));
        try {
          const baseline = (await text.list()).length === 0;
          const imp: ActiveImport = {
            id: nextImport++,
            baseline,
            files: [],
            paths: new Set(),
            skipped: 0,
            idle: undefined,
            release,
          };
          active = imp;
          touch(imp);
          resolve(imp.id);
        } catch (error) {
          reject(error);
          return;
        }
        await held;
      });
    });

  const importChunk = (id: unknown, files: unknown): { imported: number; skipped: number } => {
    const imp = activeImport(id);
    if (!Array.isArray(files)) invalid('files must be an array');
    touch(imp);
    const classifier = markdown.createRoleClassifier(config.roles);
    const now = storage.unixNow();
    let imported = 0;
    let skipped = 0;
    for (const file of files as ImportFile[]) {
      const path = acceptedPath(file, classifier);
      if (path === null || imp.paths.has(path)) {
        skipped++;
        continue;
      }
      const mtime =
        typeof file.mtime === 'number' && Number.isFinite(file.mtime) && file.mtime >= 0
          ? Math.min(Math.floor(file.mtime), now)
          : now;
      imp.paths.add(path);
      imp.files.push({ path, text: file.text, mtime });
      imported++;
    }
    imp.skipped += skipped;
    touch(imp);
    return { imported, skipped };
  };

  const importEnd = async (id: unknown): Promise<ImportEndResult> => {
    const imp = activeImport(id);
    if (imp.idle !== undefined) clearTimeout(imp.idle);
    try {
      const files = imp.files.splice(0);
      const now = storage.unixNow();
      // Names first, then texts, in one transaction on the original data, so
      // a tab that closes mid-way leaves the brain as it was.
      events.exec('BEGIN IMMEDIATE');
      let result: Awaited<ReturnType<typeof importNotes>>;
      try {
        result = await importNotes({ stores, text, config, files, now });
        events.exec('COMMIT');
      } catch (error) {
        if (events.inTransaction) events.exec('ROLLBACK');
        throw error;
      }
      const imported = result.ids.length;
      const skipped = imp.skipped + result.skipped.length;
      let index: indexing.IndexSummary;
      if (imp.baseline) {
        // A brain with no notes before this import takes it as its baseline,
        // even if an index pass already ran over the empty brain: no events.
        if (imported > 0) await stores.resetIndex();
        const summary = await current.index();
        index = {
          ...summary,
          warnings: summary.warnings.filter((w) => !w.startsWith(EMPTY_INDEX_WARNING)),
        };
      } else {
        // Into a brain with notes: the imported notes are edits like any
        // other, with one change record for the import.
        const commit = await current.commit({
          message: `Imported ${imported} ${imported === 1 ? 'note' : 'notes'}`,
        });
        index = commit.index;
      }
      return { imported, skipped, renamed: result.renamed, index };
    } finally {
      endImport(imp);
    }
  };

  // --- Export everything (PLAN.md section 2: the markdown plus the event log).
  // Every note with text, whatever its folder's role: notes in a folder
  // excluded after they were stored are still the person's files on this
  // device. (An import never stores excluded files, so those were never
  // here.) Each is visible text (links by name) at its current path, all
  // rendered at one names revision, which the log's `format` line records,
  // so the archive is a plain folder of notes that reads back to the stored
  // form. Notes are read one at a time into the zip's Blob, never joined into
  // one string; only the event log is built as one text, by the engine.
  const exportArchive = (): Promise<{ archive: Blob; notes: number; records: number }> =>
    queue(async () => {
      const zip = new ZipWriter();
      const { table } = await storage.refreshNames(stores.events, stores.names);
      const entries: { path: string; id: string; mtime: number }[] = [];
      for (const entry of await text.list()) {
        const path = table.path(entry.id);
        if (path !== null) entries.push({ path, id: entry.id, mtime: entry.mtime });
      }
      entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      let notes = 0;
      for (const entry of entries) {
        const stored = await text.read(entry.id);
        if (stored === undefined) continue;
        zip.add(entry.path, names.render(stored, table), new Date(entry.mtime * 1000));
        notes++;
      }
      const log = await current.exportLog();
      zip.add(EXPORT_LOG_NAME, log);
      let records = 0;
      for (let i = log.indexOf('\n'); i >= 0; i = log.indexOf('\n', i + 1)) records++;
      return { archive: zip.finish(), notes, records };
    });

  // --- A path that names nothing now, but once named a note.
  /**
   * The current path of the note `path` once named, when the name history
   * makes that unambiguous: exactly one note (or a link to it) ever had
   * that path, and it is placed somewhere else now. Null otherwise.
   * Excluded objects are not in the history the engine reports.
   */
  const formerPath = (path: unknown): Promise<string | null> =>
    queue(async () => {
      if (typeof path !== 'string') return null;
      let wanted: string;
      try {
        wanted = engine.normalizeNotePath(path);
      } catch {
        return null;
      }
      const { table: head } = await storage.refreshNames(stores.events, stores.names);
      if (head.lookup(wanted) !== undefined) return null;
      const history = await current.names();
      const replay = new names.NameTable();
      const held = new Set<string>();
      for (const entry of history.entries) {
        if (entry.state === 'rejected') continue;
        if (!replay.apply(entry.record, replay.revision + 1).ok) continue;
        const at = replay.lookupNote(wanted);
        if (at !== undefined) held.add(replay.resolveAlias(at));
      }
      if (held.size !== 1) return null;
      const [id] = [...held] as [string];
      const now = head.path(head.resolveAlias(id));
      return now !== null && now !== wanted ? now : null;
    });

  // --- The upgrade from version 1 (./upgrade.ts).
  const upgradeView = async (): Promise<UpgradeNotice | null> => {
    const conversion = stores.storedV1Conversion();
    const record = await upgradeRecord(stores.meta);
    if (conversion) return upgradeNotice(conversion, record);
    if (!record || record.sync === 'none') return null;
    return { convertedAt: 0, notes: 0, folders: 0, renamed: [], leftOut: [], sync: record.sync };
  };

  /**
   * Starts this copy again from the server: wipes the notes and activity on
   * the device, keeping the connection (token and brain) and the config, so
   * the next sync downloads everything. Used after an upgrade from version 1
   * (the server's copy has other ids), when nothing here is waiting to be
   * sent, or when the person chose to drop what is.
   */
  const restartFromServer = async (): Promise<void> => {
    const keep: Record<string, string> = {};
    for (const key of [META_CONNECTION, META_LAST_BRAIN, META_CONFIG]) {
      const value = await stores.meta.get(key);
      if (value !== undefined) keep[key] = value;
    }
    stores.close();
    await provider.wipe();
    await openAll();
    for (const [key, value] of Object.entries(keep)) await stores.meta.set(key, value);
    const savedConfig = keep[META_CONFIG];
    if (savedConfig !== undefined) {
      config = storage.parseBrainConfig(JSON.parse(savedConfig), 'the saved second brain config');
      current = makeEngine();
    }
  };

  // --- Config and reset.
  const updateConfig = async (next: unknown): Promise<storage.BrainConfig> => {
    const parsed = storage.parseBrainConfig(next, 'the new config');
    // Core's one way to change a config (engine.applyConfigChange): edits made
    // before are logged under the old roles, then the derived data is rebuilt
    // under the new ones, logging nothing. Notes whose role is now `excluded`
    // (or none) leave the index but stay in the text table; links into them
    // are dropped; role, half-life and analyzer changes take effect.
    await stores.meta.set(META_CONFIG, storage.serializeBrainConfig(parsed));
    await engine.applyConfigChange({ stores, text, from: config, to: parsed });
    config = parsed;
    current = makeEngine();
    return config;
  };

  const reset = async (): Promise<storage.BrainConfig> => {
    stores.close();
    await provider.wipe();
    await openAll();
    return config;
  };

  // --- Sync (./sync-controller.ts). The token and the sync record live in
  // the events database's meta, so a reset wipes them with everything else.
  const sync = new SyncController({
    engine: () => current,
    meta: () => stores.meta,
    text: () => text,
    table: async () => (await storage.refreshNames(stores.events, stores.names)).table,
    config: () => config,
    upgrade: () => upgradeRecord(stores.meta),
    restartFromServer: () => queue(() => restartFromServer()),
    finishUpgrade: () => queue(() => Promise.resolve(stores.meta.delete(META_UPGRADE))),
    queue,
    updateConfig: (next) => queue(() => updateConfig(next)),
    emit: (event) => options.emit?.(event),
    origin: options.origin ?? '',
    online: () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false),
    ...options.sync,
  });
  if (options.origin) await sync.start();

  const syncCall = (method: string, args: readonly unknown[]): Promise<unknown> => {
    if (!options.origin) invalid('sync is not available here');
    switch (method) {
      case 'syncProbe':
        return sync.probe();
      case 'syncListBrains':
        return sync.listBrains(args[0]);
      case 'syncPlan':
        return sync.plan(args[0] as Parameters<SyncController['plan']>[0]);
      case 'syncConnect':
        return sync.connect(args[0] as Parameters<SyncController['connect']>[0], args[1]);
      case 'syncDisconnect':
        return sync.disconnect();
      case 'syncSetToken':
        return sync.setToken(args[0]);
      case 'syncView':
        return sync.status();
      case 'syncNow':
        return sync.syncNow();
      case 'syncStartOver':
        return sync.startOver();
      case 'syncRestart':
        return sync.restartFromServer(args[0]);
      case 'syncDismissNotices':
        return sync.dismissNotices();
      case 'syncHint':
        sync.hint(args[0]);
        return Promise.resolve(undefined);
      case 'syncConflicts':
        return sync.conflicts();
      case 'syncResolve':
        return sync.resolve(args[0], args[1]);
      case 'syncNoteState':
        return sync.noteState(args[0], args[1]);
      case 'syncClients':
        return sync.clients(args[0]);
      case 'syncBlogSettings':
        return sync.blogSettings();
      case 'syncSaveBlogSettings':
        return sync.saveBlogSettings(args[0]);
      case 'syncCheckBlogSlug':
        return sync.checkBlogSlug(args[0]);
      case 'syncPostAddress':
        return sync.postAddress(args[0]);
      case 'syncConfigConflict':
        return Promise.resolve(sync.configConflictView());
      case 'syncResolveConfig':
        return sync.resolveConfigConflict(args[0]);
      default:
        return invalid(`no such method: ${method}`);
    }
  };

  /** Tells sync what an engine call did. */
  const afterEngineCall = (method: string, value: unknown): void => {
    if (!options.origin) return;
    if (method === 'readNote') {
      if ((value as { recorded?: unknown } | null)?.recorded === true) sync.noteChange('read');
      return;
    }
    if (!CHANGE_METHODS.has(method)) return;
    const status = (value as { status?: unknown } | null)?.status;
    if ((method === 'saveNote' || method === 'saveStored') && status !== 'saved') return;
    if (method === 'ensureDiary' && (value as { created?: unknown }).created !== true) return;
    if (method === 'commit' && (value as { committed?: unknown }).committed !== true) return;
    sync.noteChange('change');
  };

  return {
    storage: provider.storage,
    get config() {
      return config;
    },
    async handle(target, method, args) {
      if (target === 'engine') {
        if (!ENGINE_METHOD_SET.has(method)) invalid(`no such method: ${method}`);
        const value = await queue(() => {
          const fn = current[method as EngineMethod] as (...a: unknown[]) => Promise<unknown>;
          return fn.apply(current, [...args]);
        });
        afterEngineCall(method, value);
        return value;
      }
      if (method.startsWith('sync')) return syncCall(method, args);
      switch (method) {
        case 'importBegin':
          return importBegin();
        case 'importChunk':
          return importChunk(args[0], args[1]);
        case 'importEnd': {
          const result = await importEnd(args[0]);
          if (options.origin && result.imported > 0) sync.noteChange('change');
          return result;
        }
        case 'importAbort':
          if (active && active.id === args[0]) endImport(active);
          return undefined;
        case 'exportArchive':
          return exportArchive();
        case 'formerPath':
          return formerPath(args[0]);
        case 'upgradeNotice':
          return queue(() => upgradeView());
        case 'dismissUpgradeNotice':
          return queue(async () => {
            stores.clearV1Conversion();
            return upgradeView();
          });
        case 'config':
          return config;
        case 'storageKind':
          return provider.storage;
        case 'updateConfig': {
          const next = await queue(() => updateConfig(args[0]));
          // A connected device sends the change to the server soon (the shared config).
          if (options.origin) sync.noteChange('change');
          return next;
        }
        case 'reset': {
          const next = await queue(() => reset());
          if (options.origin) await sync.reload();
          return next;
        }
        default:
          return invalid(`no such method: ${method}`);
      }
    },
    close() {
      if (active) endImport(active);
      stores.close();
    },
  };
}

/** The normalized path to store `file` at, or null to skip it. */
function acceptedPath(file: ImportFile, classifier: markdown.RoleClassifier): string | null {
  if (!file || typeof file !== 'object' || typeof file.text !== 'string') return null;
  if (typeof file.path !== 'string') return null;
  let path: string;
  try {
    path = engine.normalizeNotePath(file.path.replace(/^\/+/, ''));
  } catch {
    return null;
  }
  // Never store excluded content. Markdown with no role is kept: a later
  // config may give its folder one.
  if (classifier.classify(path)?.role === 'excluded') return null;
  return path;
}
