// `somememos import-git`: the command around `importGitHistory`.

import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { markdown, names, storage } from '@somememos/core';
import { eventsSchemaVersion } from '@somememos/sqlite-store';
import { openNodeDatabase } from '@somememos/sqlite-store/node';
import {
  type Brain,
  CommandError,
  GLOBAL_OPTIONS_HELP,
  brainOptions,
  findBrainRoot,
  parseCommandArgs,
  printJson,
  withBrain,
} from '../brain/index.js';
import { v1NotePaths } from '../brain/brain.js';
import type { Command } from '../commands/types.js';
import { EXIT_OK, UsageError, type Context } from '../context.js';
import { existsAny, insideBrain } from '../indexer/index.js';
import { brainPaths, loadBrainConfig, openBrainStores } from '../store/index.js';
import { importGitHistory, type ImportGitResult } from './import.js';
import { appendImport, isEmptyTable, prepareImport } from './store.js';

const USAGE = `Usage: somememos import-git [options]

Reads the git history of the repository holding the brain, once, and records
it in the event log: an edit event for each commit that changed a memo, a
mention event for each [[link]] a commit added, and a change record (with
the commit message) for each commit that touched a note. Every note gets its
permanent id as its path first appears, and git's renames follow it, so a
renamed note's history and scores stay one. Events are dated at each
commit's author time. Imported ids come from the commits, so running it
again adds nothing. Excluded folders are never read. Only the first-parent
history is walked; changes made on a merged branch count once, at the merge.
Symbolic links to notes become links (other names for the note).

Run it right after 'somememos init' on an existing folder, before anything
indexes it: then the whole history goes in, with a name record for every
create, rename and move, and the notes end where the files are now. A file
whose name version 2 cannot keep (two names equal ignoring case) is moved,
and reported.

On a brain that was indexed already, it first runs the index pass (unless
--no-index) and stops where live indexing began, so no change is counted
twice. Each note that exists now keeps its id, and the history's events and
change records are added to it; name records are added only for notes that
no longer exist. Scores are folded afterwards.

Options:
  --ignore-commit <commit> Skip this commit's events and change record, but still
                           follow its renames. For mass rewrites, such as a folder
                           rename that rewrote links in every note. Repeatable.
  --until <date|commit>    Stop at this point: a date (YYYY-MM-DD, the whole day
                           in UTC, or an ISO date-time), @<unix seconds>, or a commit
  --dry-run                Count what would be imported; write nothing (and
                           skip the index pass)

${GLOBAL_OPTIONS_HELP}

Output lists counts only, never note paths.

Example:
  somememos import-git --brain ~/vault --ignore-commit 3f2a9c1 --dry-run
`;

export interface ImportGitCommandResult extends ImportGitResult {
  /** True when the brain had no names yet: the whole history was stored, name records included. */
  readonly fresh: boolean;
  /** Name records the conversion made (for notes, folders and dangling targets as they appear). */
  readonly nameRecords: number;
  /** What the stores newly stored; null for a dry run. */
  readonly appended: {
    readonly names: number;
    readonly log: number;
    readonly changes: number;
  } | null;
  /** Ids already stored (a repeated import); null for a dry run. */
  readonly duplicates: {
    readonly names: number;
    readonly log: number;
    readonly changes: number;
  } | null;
  /** Files moved because the conversion had to give them another name (a fresh import only). */
  readonly moved: readonly {
    readonly from: string;
    readonly to: string;
    readonly reason: string;
  }[];
  /** Events folded into scores afterwards; null for a dry run. */
  readonly folded: { readonly events: number } | null;
  /** Symbolic links to notes in the folder that became links (other names for a note). */
  readonly links: number;
}

/** The names of a brain for a dry run, read without changing anything (null: no stores yet). */
async function dryRunNames(brainDir: string): Promise<{
  table: names.NameView;
  meta: storage.MetaStore | null;
  close(): Promise<void>;
}> {
  const { eventsPath, indexPath } = brainPaths(brainDir);
  if (!existsSync(eventsPath) || !existsSync(indexPath)) {
    return { table: new names.NameTable(), meta: null, close: async () => {} };
  }
  const db = openNodeDatabase(eventsPath);
  let version: number | null;
  try {
    version = eventsSchemaVersion(db);
  } finally {
    db.close();
  }
  if (version === 1) {
    throw new CommandError(
      `this brain's event log is version 1; run any somememos command (somememos status) once to convert it, then import`,
    );
  }
  const stores = openBrainStores(brainDir);
  return {
    table: await storage.namesAt(stores.names),
    meta: stores.meta,
    close: async () => {
      await stores.close();
    },
  };
}

/** A dry run: read the history and convert it, writing nothing. */
export async function runImportGitDry(options: {
  readonly brainDir: string;
  readonly ignoreCommits?: readonly string[];
  readonly until?: string;
  readonly now?: number;
}): Promise<ImportGitCommandResult> {
  const config = loadBrainConfig(options.brainDir);
  const opened = await dryRunNames(options.brainDir);
  try {
    const now = options.now ?? storage.unixNow();
    const { history, ...result } = await importGitHistory({
      brainDir: options.brainDir,
      config,
      stores: opened.meta ? { meta: opened.meta } : null,
      dryRun: true,
      now,
      ...(options.ignoreCommits ? { ignoreCommits: options.ignoreCommits } : {}),
      ...(options.until !== undefined ? { until: options.until } : {}),
    });
    const classifier = markdown.createRoleClassifier(config.roles);
    const prepared = prepareImport({
      history,
      paths: v1NotePaths(options.brainDir, classifier),
      table: opened.table,
      now,
    });
    return {
      ...result,
      fresh: prepared.fresh,
      nameRecords: prepared.names.length,
      appended: null,
      duplicates: null,
      moved: prepared.renamed.map((r) => ({ ...r })),
      folded: null,
      links: 0,
    };
  } finally {
    await opened.close();
  }
}

/** The import into an open brain: index first unless its names are empty, read, convert, store, index, fold. */
export async function importIntoBrain(
  brain: Brain,
  options: {
    readonly ignoreCommits?: readonly string[];
    readonly until?: string;
    readonly noIndex?: boolean;
  },
): Promise<ImportGitCommandResult> {
  const now = brain.now();
  let table = await storage.namesAt(brain.stores.names);
  // A brain with names indexes first, so the import stops where live indexing began.
  if (!isEmptyTable(table) && !options.noIndex) {
    await brain.reindex();
    table = await storage.namesAt(brain.stores.names);
  }
  const { history, ...result } = await importGitHistory({
    brainDir: brain.root,
    config: brain.config,
    stores: brain.stores,
    dryRun: false,
    now,
    ...(options.ignoreCommits ? { ignoreCommits: options.ignoreCommits } : {}),
    ...(options.until !== undefined ? { until: options.until } : {}),
  });
  const prepared = prepareImport({
    history,
    paths: v1NotePaths(brain.root, brain.classifier),
    table,
    now,
  });
  const moved: { from: string; to: string; reason: string }[] = [];
  for (const m of prepared.renamed) {
    const from = insideBrain(brain.root, m.from);
    const to = insideBrain(brain.root, m.to);
    if (existsAny(from) && !existsAny(to)) {
      mkdirSync(dirname(to), { recursive: true });
      renameSync(from, to);
      moved.push({ ...m });
    }
  }
  const stored = await appendImport(brain.stores.events, brain.stores.names, prepared, { now });
  const index = await brain.reindex();
  const links = await brain.syncLinkFiles();
  return {
    ...result,
    fresh: prepared.fresh,
    nameRecords: prepared.names.length,
    appended: stored.appended,
    duplicates: stored.duplicates,
    moved,
    folded: { events: index.folded.events },
    links: links.adopted.length,
  };
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function iso(time: number): string {
  return new Date(time * 1000).toISOString().replace('.000Z', 'Z');
}

/** The human summary: counts only. */
export function formatSummary(r: ImportGitCommandResult): string {
  const lines: string[] = [];
  const c = r.commits;
  lines.push(
    `${r.dryRun ? 'Dry run: would import' : 'Imported'} ${plural(c.read - c.afterCutoff, 'commit')}: ` +
      `${c.imported} with notes, ${c.ignored} ignored, ${c.withoutNotes} without notes.`,
  );
  if (r.ignoreNotFound > 0) {
    lines.push(`${plural(r.ignoreNotFound, '--ignore-commit')} not found in the history read.`);
  }
  lines.push(`Events: ${r.events.edit} edit, ${r.events.mention} mention.`);
  lines.push(
    `Renames: ${r.renames.git} from git, ${r.renames.dangling} dangling link${r.renames.dangling === 1 ? '' : 's'} later created.`,
  );
  lines.push(
    r.fresh
      ? `Name records: ${r.nameRecords} (the whole history of names).`
      : `Name records: ${r.nameRecords} (for notes that no longer exist; notes that exist keep their ids).`,
  );
  lines.push(`Change records: ${r.changeRecords}.`);
  if (r.appended && r.duplicates) {
    lines.push(
      `Stored ${r.appended.names} name records, ${r.appended.log} events and ${r.appended.changes} change records; ` +
        `skipped ${r.duplicates.names + r.duplicates.log + r.duplicates.changes} already stored.`,
    );
  }
  if (r.moved.length > 0) {
    lines.push(
      `Moved ${plural(r.moved.length, 'file')} whose name version 2 cannot keep as it is.`,
    );
  }
  if (r.links > 0) lines.push(`${plural(r.links, 'symbolic link')} to notes became links.`);
  if (r.folded) lines.push(`Folded ${r.folded.events} events.`);
  const cutoff =
    r.cutoff.source === 'first-indexed'
      ? `the first index (${iso(r.cutoff.time + 1)})`
      : r.cutoff.source === 'until-date'
        ? `--until (${iso(r.cutoff.time)})`
        : r.cutoff.source === 'until-commit'
          ? '--until commit'
          : 'now';
  lines.push(`History read up to ${cutoff}${c.afterCutoff > 0 ? ', where it stopped' : ''}.`);
  if (r.blobs.skipped > 0) {
    lines.push(`${plural(r.blobs.skipped, 'note version')} too large or binary to read for links.`);
  }
  lines.push(`Took ${(r.elapsedMs / 1000).toFixed(1)} s.`);
  return `${lines.join('\n')}\n`;
}

export const importGitCommand: Command = {
  name: 'import-git',
  summary: 'Import the brain’s git history into the event log, once',
  usage: USAGE,
  async run(args: string[], ctx: Context): Promise<number> {
    const { values, positionals, globals } = parseCommandArgs(
      args,
      {
        'ignore-commit': { type: 'string', multiple: true },
        until: { type: 'string' },
        'dry-run': { type: 'boolean' },
      },
      { allowPositionals: true },
    );
    if (globals.help) {
      ctx.stdout(USAGE);
      return EXIT_OK;
    }
    if (positionals.length > 0) throw new UsageError(`unexpected argument '${positionals[0]}'`);
    if (values.until === '') throw new UsageError('--until needs a date or a commit');
    const dryRun = values['dry-run'] ?? false;
    const common = {
      ignoreCommits: values['ignore-commit'] ?? [],
      dryRun,
      ...(values.until !== undefined ? { until: values.until } : {}),
    };
    const print = (result: ImportGitCommandResult): number => {
      if (globals.json) printJson(ctx, result);
      else ctx.stdout(formatSummary(result));
      return EXIT_OK;
    };

    if (dryRun) {
      // Writes nothing: no index pass, and stores are opened only if they exist.
      const brainDir = findBrainRoot(ctx, globals.brain);
      return print(await runImportGitDry({ brainDir, ...common }));
    }
    return withBrain(ctx, brainOptions(globals, { autoIndex: false }), async (brain) =>
      print(await importIntoBrain(brain, { ...common, noIndex: globals.noIndex })),
    );
  },
};
