// The brain context every local command runs in (PLAN.md section 4, "Working
// copies hold visible text"): find the brain, load its config, open its
// stores (converting a version 1 brain in place), make the brain's folder a
// working folder over core's adapter (`storage.createWorkingFolder` on the
// file system), finish an interrupted respell, create the engine, keep link
// files in step, run the automatic index pass, report files that do not
// match, remind about uncommitted changes, and always close the stores.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { engine as engineApi, indexing, markdown, names, storage } from '@somememos/core';
import type { SqliteV1Conversion } from '@somememos/sqlite-store';
import { type Context, clockOf } from '../context.js';
import {
  createFsFileStore,
  existsAny,
  findRespellTemps,
  insideBrain,
  walkMarkdown,
} from '../indexer/index.js';
import { type BrainStores, SIDECAR_DIR, loadBrainConfig, openBrainStores } from '../store/index.js';
import { configPath } from '../store/config.js';
import { brainPaths } from '../store/open.js';
import type { GlobalOptions } from './args.js';
import { readCloneRemote, sidecarKind } from '../remote/config.js';
import { adoptInBulk } from './adopt.js';
import { type LinkFilesReport, reconcileLinkFiles } from './link-files.js';
import { CommandError, plural, warn } from './output.js';

type IndexSummary = indexing.IndexSummary;

/** No brain was found. Exit code 1; the message names `somememos init`. */
export class BrainNotFoundError extends CommandError {
  override name = 'BrainNotFoundError';
}

/** How long a command waits for another process's write lock on a database, in ms. */
export const BRAIN_BUSY_TIMEOUT_MS = 30_000;

/**
 * Durable meta key: set when a clone (an offline copy) was converted from
 * version 1. Its ids are this copy's own, so it cannot sync with the server's
 * converted brain; `sync` refuses and says how to start again.
 */
export const META_V1_CLONE = 'cli.v1ConvertedClone';

/** True when `dir` holds `.somememos/config.json`. */
export function isBrainRoot(dir: string): boolean {
  return existsSync(join(dir, SIDECAR_DIR, 'config.json'));
}

/**
 * The brain's root directory. In order: `explicit` (`--brain`, relative to
 * the working directory), `$SOMEMEMOS_BRAIN`, else the nearest folder at or
 * above `ctx.cwd` holding `.somememos/config.json`. An explicit or environment
 * directory must itself be a brain root. Throws `BrainNotFoundError`.
 */
export function findBrainRoot(ctx: Context, explicit?: string): string {
  const given = explicit ?? ctx.env.SOMEMEMOS_BRAIN;
  if (given !== undefined && given !== '') {
    const dir = resolve(ctx.cwd, given);
    if (!isBrainRoot(dir)) {
      const how = explicit !== undefined ? '--brain' : 'SOMEMEMOS_BRAIN';
      throw new BrainNotFoundError(
        `${how} names ${dir}, which is not a brain (no ${SIDECAR_DIR}/config.json); run 'somememos init ${given}' to create one`,
      );
    }
    return dir;
  }
  let dir = resolve(ctx.cwd);
  for (;;) {
    if (isBrainRoot(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (ctx.env.SOMEMEMOS_SERVER && ctx.env.SOMEMEMOS_BRAIN_ID) {
    throw new BrainNotFoundError(
      `no local brain found in ${resolve(ctx.cwd)} or any folder above it, and this command works only in local mode (SOMEMEMOS_SERVER selects remote mode for the other commands); for an offline copy, run somememos clone`,
    );
  }
  throw new BrainNotFoundError(
    `no brain found in ${resolve(ctx.cwd)} or any folder above it; run 'somememos init' to create one, or pass --brain <dir>`,
  );
}

/** Everything a command needs about the brain it runs in. */
export interface Brain {
  /** Absolute path of the brain's root directory. */
  readonly root: string;
  /** The config in effect (a folder move may rewrite its role patterns; the file follows). */
  readonly config: storage.BrainConfig;
  /** `markdown.createRoleClassifier(config.roles)`. */
  readonly classifier: markdown.RoleClassifier;
  /** The open stores; `withBrain` closes them. */
  readonly stores: BrainStores;
  /** The brain's plain files. */
  readonly files: storage.FileStore;
  /** The brain's folder as core's working folder (visible text at one names revision). */
  readonly working: storage.WorkingFolder;
  /** Core's engine over `stores` and `working`: what commands call. */
  readonly engine: engineApi.Engine;
  /** The clock (whole Unix seconds); the same one the stores use. */
  readonly now: () => number;
  /** The command's context. */
  readonly ctx: Context;
  /** The result of this command's index pass, or null if none ran (`--no-index` or opted out). */
  readonly index: IndexSummary | null;
  /**
   * Runs an index pass now (printing its warnings, and any files that do
   * not match, to stderr) and records it in `index`. `withBrain` calls it
   * before the command unless skipped.
   */
  reindex(options?: { readonly rebuild?: boolean }): Promise<IndexSummary>;
  /** Brings link files (symbolic links, or copies) in step with the links; prints what needs the person. */
  syncLinkFiles(): Promise<LinkFilesReport>;
  /**
   * A user-supplied path (absolute, or relative to the working directory) as
   * a brain-relative path with `/` separators, or null when it is outside the
   * brain.
   */
  brainPath(userPath: string): string | null;
  /** A brain-relative path for display: relative to the working directory when it is inside the brain. */
  displayPath(path: string): string;
}

export interface WithBrainOptions {
  /** `--brain`. */
  readonly brain?: string;
  /** `--no-index`: skip the automatic index pass. */
  readonly noIndex?: boolean;
  /** False for commands that must not index first (they may call `brain.reindex` themselves). Default true. */
  readonly autoIndex?: boolean;
  /**
   * After the command, print a one-line reminder on stderr when changed
   * notes are not committed. Default true; `commit`, `status` and `init` turn
   * it off. Never printed with `json`.
   */
  readonly remind?: boolean;
  /** `--json`: no reminder. */
  readonly json?: boolean;
  /**
   * Print the files that do not match their notes (a missing note, new
   * files) after the automatic pass. Default true; `mv`, `rm` and `status`
   * turn it off: they settle or list them themselves.
   */
  readonly reportUnmatched?: boolean;
}

/** `WithBrainOptions` from parsed global options. */
export function brainOptions(globals: GlobalOptions, extra: Partial<WithBrainOptions> = {}) {
  return {
    ...(globals.brain === undefined ? {} : { brain: globals.brain }),
    noIndex: globals.noIndex,
    json: globals.json,
    ...extra,
  } satisfies WithBrainOptions;
}

/** The note paths a version 1 brain holds now: its markdown files that have a role and are not excluded. */
export function v1NotePaths(root: string, classifier: markdown.RoleClassifier): string[] {
  return walkMarkdown(root)
    .map((f) => f.path)
    .filter((p) => {
      if (markdown.normalizePath(p) !== p) return false;
      const role = classifier.classify(p)?.role ?? null;
      return role !== null && role !== 'excluded';
    });
}

const RENAME_REASONS: Record<storage.ConvertV1Renamed['reason'], string> = {
  'name-taken': 'another note in its folder has the same name, ignoring case',
  'folder-clash': 'a folder has the same name',
  'invalid-name': 'its name cannot be kept as it is',
  extension: 'note files now end in a lower-case .md',
};

/**
 * Finishes a version 1 conversion (PLAN.md section 4, "Upgrading"): moves the
 * files the conversion renamed, maps the uncommitted list from paths to ids,
 * marks a clone as needing a fresh start, tells the person what happened and
 * where the backup is, and forgets the record. Safe to repeat: a crash before
 * the end leaves the record, and the next command finishes it.
 */
export async function finishV1Conversion(
  ctx: Context,
  root: string,
  stores: BrainStores,
  conversion: SqliteV1Conversion,
): Promise<void> {
  const r = conversion.report;
  const lines: string[] = [
    `converted this brain to version 2 (every note and folder now has a permanent id): ${plural(r.notes, 'note')} (${r.placed} with files), ${plural(r.folders, 'folder')}, ${plural(r.renames.applied, 'rename')} replayed, ${plural(r.events, 'event')}, ${plural(r.changes, 'change record')}`,
  ];
  for (const m of r.renamed) {
    const from = insideBrain(root, m.from);
    const to = insideBrain(root, m.to);
    if (existsAny(from) && !existsAny(to)) {
      mkdirSync(dirname(to), { recursive: true });
      renameSync(from, to);
    }
    if (existsAny(to)) lines.push(`moved ${m.from} to ${m.to}: ${RENAME_REASONS[m.reason]}`);
    else
      lines.push(
        `could not move ${m.from} to ${m.to} (${RENAME_REASONS[m.reason]}); move it by hand`,
      );
  }
  if (conversion.contentLeftOut.length > 0) {
    lines.push(
      `${plural(conversion.contentLeftOut.length, 'stored text')} had no file and ${conversion.contentLeftOut.length === 1 ? 'was' : 'were'} not converted (kept in the backup)`,
    );
  }
  const uncommitted = await indexing.readUncommitted(stores.meta);
  if (uncommitted.some((p) => !names.isNoteId(p))) {
    await indexing.writeUncommitted(
      stores.meta,
      uncommitted
        .map((p) => (names.isNoteId(p) ? p : conversion.ids[p]))
        .filter((id): id is string => id !== undefined),
    );
  }
  if (readCloneRemote(root)) {
    await stores.meta.set(META_V1_CLONE, String(conversion.convertedAt));
    lines.push(
      `this brain is an offline copy: it cannot sync again, because the server's brain gets ids of its own; 'somememos sync' says how to start a fresh copy`,
    );
  }
  const backup = brainPaths(root).v1BackupPath;
  if (existsSync(backup)) {
    lines.push(`the version 1 event log is kept at ${backup}; delete it once you are happy`);
  }
  await storage.refreshNames(stores.events, stores.names);
  stores.clearV1Conversion();
  for (const line of lines) ctx.stderr(`somememos: ${line}\n`);
}

/**
 * Puts back files a crashed respell left as `<path>.respell-<id>` (core's
 * `resume()` finishes the journal but does not look for them), then resumes.
 * Before resuming, a file goes back where it came from when that is free and
 * nothing is already at its new place; after resuming, any left over goes to
 * its note's path, respelled for the names it is now read at.
 */
export async function resumeRespell(
  ctx: Context,
  root: string,
  stores: storage.Stores,
  working: storage.WorkingFolder,
): Promise<void> {
  const temps = findRespellTemps(root);
  let journal: storage.RespellJournal | null = null;
  try {
    const text = await stores.meta.get(storage.META_RESPELL_JOURNAL);
    if (text !== undefined) journal = JSON.parse(text) as storage.RespellJournal;
  } catch {
    journal = null;
  }
  if (temps.length === 0) {
    if (journal) await working.resume();
    return;
  }
  const after = journal ? await storage.namesAt(stores.names, journal.to) : null;
  const left: typeof temps = [];
  for (const t of temps) {
    const newPath = after?.get(t.id)?.object === 'note' ? after.path(t.id) : null;
    const newBusy = newPath !== null && newPath !== t.from && existsAny(insideBrain(root, newPath));
    if (!existsAny(insideBrain(root, t.from)) && !newBusy) {
      renameSync(insideBrain(root, t.path), insideBrain(root, t.from));
    } else left.push(t);
  }
  if (journal) await working.resume();
  const before = journal ? await storage.namesAt(stores.names, journal.from) : null;
  const now = journal ? await storage.namesAt(stores.names, journal.to) : null;
  for (const t of left) {
    const dest = await working.pathOf(t.id);
    const full = insideBrain(root, t.path);
    if (dest === null || existsAny(insideBrain(root, dest))) {
      warn(
        ctx,
        `${t.path} holds the text of a note that an interrupted rename was moving, and its place is taken; move it where it belongs by hand`,
      );
      continue;
    }
    let text = readFileSync(full, 'utf8');
    if (before && now) text = names.respell(text, before, now, t.id).text;
    const mtime = statSync(full).mtime;
    const target = insideBrain(root, dest);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text, 'utf8');
    utimesSync(target, mtime, mtime);
    rmSync(full);
    warn(ctx, `finished an interrupted rename: ${t.path} is back at ${dest}`);
  }
}

/** What `openLocalBrain` opened. Close `stores` when done. */
export interface LocalBrain {
  readonly config: storage.BrainConfig;
  readonly stores: BrainStores;
  readonly files: storage.FileStore;
  readonly working: storage.WorkingFolder;
  readonly engine: engineApi.Engine;
}

/**
 * Opens a local brain's stack (see the top of this file) without running a
 * command: the stores (converting version 1), the working folder (resuming a
 * respell), and the engine, which writes `config.json` when a folder move
 * rewrites a role pattern.
 */
export async function openLocalBrain(
  ctx: Context,
  root: string,
  options: { readonly now?: () => number; readonly config?: storage.BrainConfig } = {},
): Promise<LocalBrain> {
  const config = options.config ?? loadBrainConfig(root);
  const classifier = markdown.createRoleClassifier(config.roles);
  const now = options.now ?? clockOf(ctx);
  const stores = openBrainStores(root, {
    analyzer: config.analyzer,
    now,
    busyTimeoutMs: BRAIN_BUSY_TIMEOUT_MS,
    v1: () => ({ paths: v1NotePaths(root, classifier) }),
  });
  try {
    const conversion = stores.converted ?? stores.storedV1Conversion() ?? null;
    if (conversion) await finishV1Conversion(ctx, root, stores, conversion);
    const files = createFsFileStore(root);
    const working = storage.createWorkingFolder({ files, names: stores.names, meta: stores.meta });
    await resumeRespell(ctx, root, stores, working);
    const engine = engineApi.createEngine({
      stores,
      text: working,
      config,
      now,
      onConfigChange: (next) => {
        writeFileSync(configPath(root), storage.serializeBrainConfig(next));
      },
    });
    return { config, stores, files, working, engine };
  } catch (error) {
    await stores.close();
    throw error;
  }
}

/**
 * The lines that tell the person about files that do not match their notes
 * (PLAN.md section 4): a missing note and a new file at once may be a rename
 * done with another tool, so nothing changes until `mv`, `rm` or `commit`
 * says which it was. Empty when there is nothing to say.
 */
export function unmatchedLines(
  missing: readonly { readonly path: string }[],
  unknown: readonly string[],
  show: (path: string) => string,
): string[] {
  if (missing.length === 0) return [];
  const lines: string[] = [];
  if (missing.length === 1 && unknown.length === 1) {
    const [m, u] = [show((missing[0] as { path: string }).path), show(unknown[0] as string)];
    lines.push(
      `${m} is missing and ${u} is new; nothing changes until you say which it was:`,
      `  renamed or moved it:  somememos mv ${m} ${u}`,
      `  deleted it:           somememos rm ${m}`,
      `  ${u} is a new note:  somememos commit ${u}   (and somememos rm ${m} if it is gone)`,
    );
    return lines;
  }
  const what =
    unknown.length > 0
      ? `${plural(missing.length, 'note')} missing and ${plural(unknown.length, 'new file')}; nothing changes until you say which is which:`
      : `${plural(missing.length, 'note')} missing (deleted or moved with another tool); nothing changes until you say which:`;
  lines.push(what);
  const SHOWN = 10;
  for (const m of missing.slice(0, SHOWN)) lines.push(`  missing: ${show(m.path)}`);
  if (missing.length > SHOWN)
    lines.push(
      `  … and ${missing.length - SHOWN} more missing (somememos status --json lists them)`,
    );
  for (const u of unknown.slice(0, SHOWN)) lines.push(`  new:     ${show(u)}`);
  if (unknown.length > SHOWN) lines.push(`  … and ${unknown.length - SHOWN} more new`);
  lines.push(
    `  renamed or moved:  somememos mv <missing> <new>`,
    `  deleted:           somememos rm <missing>`,
    ...(unknown.length > 0 ? [`  a new note:        somememos commit <new>`] : []),
  );
  return lines;
}

/**
 * Opens the brain, runs the automatic index pass (an incremental index plus
 * fold, fast when nothing changed) unless `noIndex` is set or `autoIndex` is
 * false, calls `fn`, and always closes the stores.
 *
 * ```ts
 * return withBrain(ctx, brainOptions(globals), async (brain) => {
 *   const status = await brain.engine.status();
 *   emit(ctx, globals.json, status, (r) => `${r.notes.total} notes`);
 *   return EXIT_OK;
 * });
 * ```
 */
export async function withBrain<T>(
  ctx: Context,
  options: WithBrainOptions,
  fn: (brain: Brain) => T | Promise<T>,
): Promise<T> {
  const root = findBrainRoot(ctx, options.brain);
  const kind = sidecarKind(root);
  if (kind.kind === 'remote') {
    throw new CommandError(
      `this command works only in local mode, and ${root} is a working folder for brain ${kind.config.brainId} on ${kind.config.server}; for an offline copy, run somememos clone`,
    );
  }
  const now = clockOf(ctx);
  const config = loadBrainConfig(root);
  // A config.json edited since the last command: re-index for it without
  // taking the change for activity (core's reconcileConfig), before anything
  // reads the files with the new roles.
  const opened = await openLocalBrain(ctx, root, { now, config });
  const { stores, files, working, engine } = opened;
  const cwd = resolve(ctx.cwd);
  const cwdInside = cwd === root || cwd.startsWith(root + sep);

  let index: IndexSummary | null = null;
  const brain: Brain = {
    root,
    get config() {
      return engine.config;
    },
    get classifier() {
      return markdown.createRoleClassifier(engine.config.roles);
    },
    stores,
    files,
    working,
    engine,
    now,
    ctx,
    get index() {
      return index;
    },
    async reindex(opts = {}) {
      // Many new files at once (a first index): one name write, not one each.
      const bulk = await adoptInBulk({ stores, working, files, config: engine.config, now });
      const pass = await engine.index(opts.rebuild ? { rebuild: true } : {});
      const summary = bulk.length > 0 ? { ...pass, adopted: [...bulk, ...pass.adopted] } : pass;
      for (const w of summary.warnings) warn(ctx, w);
      if (!options.json && options.reportUnmatched !== false) {
        for (const line of unmatchedLines(summary.missing, summary.unknown, brain.displayPath)) {
          ctx.stderr(`somememos: ${line}\n`);
        }
      }
      index = summary;
      return summary;
    },
    async syncLinkFiles() {
      const report = await reconcileLinkFiles({
        root,
        engine,
        meta: stores.meta,
        symlinks: !ctx.env.SOMEMEMOS_LINK_COPIES,
      });
      for (const w of report.warnings) warn(ctx, w);
      if (report.copies.length > 0) {
        warn(
          ctx,
          `symbolic links cannot be made here, so ${report.copies.join(', ')} ${report.copies.length === 1 ? 'is a copy' : 'are copies'} of ${report.copies.length === 1 ? 'its note' : 'their notes'}, kept in step by somememos`,
        );
      }
      for (const p of report.adopted)
        warn(
          ctx,
          `${p} is a symbolic link to a note: it is now a link (another name for that note)`,
        );
      return report;
    },
    brainPath(userPath) {
      const abs = isAbsolute(userPath) ? userPath : resolve(cwd, userPath);
      const rel = relative(root, abs);
      if (rel === '') return '';
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
      return rel.split(sep).join('/');
    },
    displayPath(path) {
      if (!cwdInside) return join(root, path);
      const rel = relative(cwd, join(root, path));
      return rel.split(sep).join('/');
    },
  };

  try {
    await engineApi.reconcileConfig({ stores, text: working, config, now });
    await brain.syncLinkFiles();
    if (options.autoIndex !== false && !options.noIndex) await brain.reindex();
    const result = await fn(brain);
    await brain.syncLinkFiles();
    if (options.remind !== false && !options.json) await remindUncommitted(ctx, stores);
    return result;
  } finally {
    await stores.close();
  }
}

/** The forgotten-commit reminder (PLAN.md section 6): one line on stderr, or nothing. */
export async function remindUncommitted(ctx: Context, stores: storage.Stores): Promise<void> {
  const n = (await indexing.readUncommitted(stores.meta)).length;
  if (n === 0) return;
  ctx.stderr(
    `somememos: ${plural(n, 'changed note')} not committed; run somememos commit -m "<why>"\n`,
  );
}

/** True when `dir` exists and is a directory. */
export function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}
